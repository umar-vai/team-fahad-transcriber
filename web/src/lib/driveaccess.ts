/**
 * Opens a Google Drive link for one person: first the ways that work for everyone (service account, API key,
 * public link), then the Drive accounts connected to the teams this person manages. So a private file works
 * only for people who may already use that Drive account on the Automation page.
 */
import { env } from "cloudflare:workers";
import { driveAccessToken, driveGet, getConnections, type DriveConnection } from "./autodrive";
import type { User } from "./auth";
import { apiWithKey, apiWithServiceAccount, driveFileUrl, driveFolderUrl, isMedia, isMp4Media, listDriveFolder, type ApiGet, type DriveFolder } from "./drive";
import { driveFileName } from "./drivename";
import { serviceAccount } from "./google";
import { HttpError } from "./http";
import { accessibleWorkspaces } from "./workspaces";

const FOLDER_MIME = "application/vnd.google-apps.folder";
const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";

export const isServerMedia = (name: string, mimeType?: string) => isMedia(name, mimeType) || isMp4Media(name, mimeType);

/** Drive accounts this person may read. Admins manage every team, but customers' own Drives stay private to them. */
async function connectionsOf(user: User): Promise<DriveConnection[]> {
  const teams = (await accessibleWorkspaces(user)).filter((a) => a.canManage && a.workspace.feature_drive && !(a.role === "admin" && a.workspace.kind === "customer"));
  return (await Promise.all(teams.map((team) => getConnections(team.workspace.id)))).flat();
}

const accountGet = (connection: DriveConnection): ApiGet => async (path, params) => driveGet(await driveAccessToken(connection), path, params);

export interface DriveFileInfo {
  id: string;
  title: string;
  /** Set when only a connected Drive account can open the file. */
  accountId?: string;
}

export async function findDriveFile(user: User, id: string): Promise<DriveFileInfo> {
  const ways: { get: ApiGet; accountId?: string }[] = [];
  if (serviceAccount()) ways.push({ get: apiWithServiceAccount() });
  if (env.GOOGLE_DRIVE_API_KEY) ways.push({ get: apiWithKey(env.GOOGLE_DRIVE_API_KEY) });
  const read = async (get: ApiGet, fileId: string) => get(`files/${fileId}`, { fields: "id,name,mimeType,shortcutDetails", supportsAllDrives: "true" });
  const attempt = async (way: { get: ApiGet; accountId?: string }): Promise<DriveFileInfo | null> => {
    let file: any;
    try {
      file = await read(way.get, id);
      if (file.mimeType === SHORTCUT_MIME && file.shortcutDetails?.targetId) file = await read(way.get, String(file.shortcutDetails.targetId));
    } catch {
      return null; // This way cannot see the file; the next one may.
    }
    const name = String(file.name || "Google Drive file");
    if (file.mimeType === FOLDER_MIME) throw new HttpError(400, "This link is a Drive folder. Use transcribe_drive_folder for it.");
    if (!isServerMedia(name, file.mimeType)) throw new HttpError(400, `"${name}" is not a supported recording. Supported: MP3, WAV, FLAC (up to 12 MB), M4A, MP4 and MOV.`);
    return { id: String(file.id || id), title: name.replace(/\.[A-Za-z0-9]{2,5}$/, "").slice(0, 200), accountId: way.accountId };
  };
  for (const way of ways) {
    const found = await attempt(way);
    if (found) return found;
  }
  for (const connection of await connectionsOf(user)) {
    const found = await attempt({ get: accountGet(connection), accountId: connection.id });
    if (found) return found;
  }
  // No key can see it: it may still be public. The job reports it when it is not.
  return { id, title: (await driveFileName(id).catch(() => null)) || "Google Drive file" };
}

export async function findDriveFolder(user: User, id: string): Promise<DriveFolder & { accountId?: string }> {
  let empty: DriveFolder | null = null;
  let problem: unknown = null;
  try {
    const folder = await listDriveFolder(id, { mp4: true });
    if (folder.files.length) return folder;
    empty = folder;
  } catch (error) {
    problem = error;
  }
  for (const connection of await connectionsOf(user)) {
    try {
      const folder = await listDriveFolder(id, { mp4: true, get: accountGet(connection) });
      return { ...folder, accountId: connection.id };
    } catch {
      // This account cannot open the folder; the next one may.
    }
  }
  if (empty) return empty;
  throw problem;
}

export interface DriveHit {
  name: string;
  folder: boolean;
  link: string;
  modified: string;
  size: number | null;
  account: string;
}

/** Recordings and folders in the connected Drive accounts whose name contains the text (newest first without a text). */
export async function searchDrive(user: User, text: string, limit = 25): Promise<{ accounts: string[]; hits: DriveHit[]; problems: string[] }> {
  const connections = await connectionsOf(user);
  const name = text.trim().slice(0, 100).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const kinds = "(mimeType contains 'audio/' or mimeType contains 'video/' or mimeType = 'application/vnd.google-apps.folder')";
  const problems: string[] = [];
  const lists = await Promise.all(connections.map(async (connection) => {
    try {
      const page = await accountGet(connection)("files", {
        q: `trashed = false and ${name ? `${kinds} and name contains '${name}'` : kinds.replace(/ or mimeType = '[^']+'/, "")}`,
        fields: "files(id,name,mimeType,size,modifiedTime)",
        orderBy: "modifiedTime desc",
        pageSize: "100",
        corpora: "allDrives",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });
      return (page.files || [])
        .filter((file: any) => file.mimeType === FOLDER_MIME || isServerMedia(String(file.name), file.mimeType))
        .map((file: any): DriveHit => {
          const folder = file.mimeType === FOLDER_MIME;
          return {
            name: String(file.name), folder, link: folder ? driveFolderUrl(file.id) : driveFileUrl(file.id),
            modified: String(file.modifiedTime || "").slice(0, 10), size: file.size ? Number(file.size) : null, account: connection.google_email,
          };
        });
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
      return [];
    }
  }));
  const hits = lists.flat().sort((a, b) => b.modified.localeCompare(a.modified)).slice(0, limit);
  return { accounts: connections.map((c) => c.google_email), hits, problems };
}

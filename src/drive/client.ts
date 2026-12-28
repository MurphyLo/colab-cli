import { auth as googleAuth, drive as createDrive, drive_v3 } from '@googleapis/drive';

// --- Types ---

export interface DriveFileInfo {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  createdTime?: string;
  modifiedTime?: string;
  description?: string;
  trashed?: boolean;
  parents?: string[];
  driveId?: string;
  md5Checksum?: string;
  ownedByMe?: boolean;
  ownerEmail?: string;
  ownerDisplayName?: string;
  capabilities?: {
    canCopy?: boolean;
    canEdit?: boolean;
    canRename?: boolean;
    canMoveItemWithinDrive?: boolean;
    canMoveItemOutOfDrive?: boolean;
  };
}

export interface DriveListResult {
  files: DriveFileInfo[];
  nextPageToken?: string | null;
}

const FOLDER_MIME = 'application/vnd.google-apps.folder';

/**
 * Sentinel folder ID representing the virtual "Shared with me" collection.
 * Drive's real ID alphabet is [A-Za-z0-9_-] with lengths in the high teens
 * and up, so this short literal cannot collide with a real Drive ID.
 */
export const SHARED_WITH_ME_ID = 'shared';

const FILE_FIELDS = [
  'id',
  'name',
  'mimeType',
  'size',
  'createdTime',
  'modifiedTime',
  'description',
  'trashed',
  'parents',
  'driveId',
  'md5Checksum',
  'ownedByMe',
  'owners(displayName,emailAddress)',
  'capabilities(canCopy,canEdit,canRename,canMoveItemWithinDrive,canMoveItemOutOfDrive)',
].join(', ');

function mapFile(f: drive_v3.Schema$File): DriveFileInfo {
  const owner = f.owners?.[0];
  return {
    id: f.id!,
    name: f.name!,
    mimeType: f.mimeType!,
    size: f.size ?? undefined,
    createdTime: f.createdTime ?? undefined,
    modifiedTime: f.modifiedTime ?? undefined,
    description: f.description ?? undefined,
    trashed: f.trashed ?? undefined,
    parents: (f.parents as string[]) ?? undefined,
    driveId: f.driveId ?? undefined,
    md5Checksum: f.md5Checksum ?? undefined,
    ownedByMe: f.ownedByMe ?? undefined,
    ownerEmail: owner?.emailAddress ?? undefined,
    ownerDisplayName: owner?.displayName ?? undefined,
    capabilities: f.capabilities ? {
      canCopy: f.capabilities.canCopy ?? undefined,
      canEdit: f.capabilities.canEdit ?? undefined,
      canRename: f.capabilities.canRename ?? undefined,
      canMoveItemWithinDrive: f.capabilities.canMoveItemWithinDrive ?? undefined,
      canMoveItemOutOfDrive: f.capabilities.canMoveItemOutOfDrive ?? undefined,
    } : undefined,
  };
}

// --- Client creation ---

function createDriveClient(accessToken: string): drive_v3.Drive {
  const auth = new googleAuth.OAuth2();
  auth.setCredentials({ access_token: accessToken });

  return createDrive({ version: 'v3', auth });
}

// --- File operations ---

export async function listFiles(
  token: string,
  parentId?: string,
  pageToken?: string,
): Promise<DriveListResult> {
  const drive = createDriveClient(token);
  const isShared = parentId === SHARED_WITH_ME_ID;
  // "Shared with me" is a virtual collection: items have no parent in the
  // user's namespace, so we filter by sharedWithMe instead of an `in parents`
  // clause. The owner-name ordering matches Drive's web UI for this view.
  const q = isShared
    ? 'sharedWithMe = true and trashed = false'
    : `'${parentId || 'root'}' in parents and trashed = false`;
  const res = await drive.files.list({
    q,
    fields: `nextPageToken, files(${FILE_FIELDS})`,
    pageSize: 100,
    orderBy: isShared ? 'folder,sharedWithMeTime desc,name' : 'folder,name',
    pageToken: pageToken || undefined,
  });

  const files: DriveFileInfo[] = (res.data.files || []).map(mapFile);

  return { files, nextPageToken: res.data.nextPageToken };
}

export async function getFileMetadata(
  token: string,
  fileId: string,
): Promise<DriveFileInfo> {
  const drive = createDriveClient(token);
  const res = await drive.files.get({
    fileId,
    fields: FILE_FIELDS,
    supportsAllDrives: true,
  });
  return mapFile(res.data);
}

export async function copyDriveItem(
  token: string,
  fileId: string,
  newParentId: string,
  newName?: string,
): Promise<DriveFileInfo> {
  const drive = createDriveClient(token);
  const res = await drive.files.copy({
    fileId,
    supportsAllDrives: true,
    requestBody: {
      parents: [newParentId],
      ...(newName ? { name: newName } : {}),
    },
    fields: FILE_FIELDS,
  });
  return mapFile(res.data);
}

export async function createFolder(
  token: string,
  name: string,
  parentId?: string,
): Promise<string> {
  const drive = createDriveClient(token);
  const res = await drive.files.create({
    requestBody: {
      name,
      mimeType: FOLDER_MIME,
      parents: [parentId || 'root'],
    },
    fields: 'id',
  });
  return res.data.id!;
}

export async function trashFile(token: string, fileId: string): Promise<void> {
  const drive = createDriveClient(token);
  await drive.files.update({
    fileId,
    requestBody: { trashed: true },
  });
}

export async function permanentlyDelete(token: string, fileId: string): Promise<void> {
  const drive = createDriveClient(token);
  await drive.files.delete({ fileId });
}

export async function moveDriveItem(
  token: string,
  itemId: string,
  newParentId: string,
): Promise<void> {
  const drive = createDriveClient(token);
  // Drive folders and regular files are both items whose parents can be updated.
  const meta = await getFileMetadata(token, itemId);
  const previousParents = (meta.parents || []).join(',');

  await drive.files.update({
    fileId: itemId,
    addParents: newParentId,
    removeParents: previousParents,
    fields: 'id, parents',
  });
}

export async function renameDriveItem(
  token: string,
  itemId: string,
  newName: string,
): Promise<DriveFileInfo> {
  const drive = createDriveClient(token);
  const res = await drive.files.update({
    fileId: itemId,
    supportsAllDrives: true,
    requestBody: { name: newName },
    fields: FILE_FIELDS,
  });
  return mapFile(res.data);
}

export async function findFileByName(
  token: string,
  fileName: string,
  parentId: string,
): Promise<DriveFileInfo | undefined> {
  const drive = createDriveClient(token);
  const q = `name = '${fileName.replace(/'/g, "\\'")}' and '${parentId}' in parents and trashed = false and mimeType != '${FOLDER_MIME}'`;
  const res = await drive.files.list({
    q,
    fields: `files(${FILE_FIELDS})`,
    pageSize: 1,
  });
  const files = res.data.files || [];
  if (files.length === 0) return undefined;
  return mapFile(files[0]);
}

export { FOLDER_MIME };

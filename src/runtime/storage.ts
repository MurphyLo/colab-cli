import fs from 'fs';
import { UUID } from 'crypto';
import { z } from 'zod';
import { log } from '../logging/index.js';
import { PROFILE_DIR, SERVERS_FILE } from '../config.js';
import { isUUID } from '../utils/uuid.js';

const VARIANTS = ['DEFAULT', 'GPU', 'TPU'] as const;

const StoredServerSchema = z.object({
  id: z
    .string()
    .refine(isUUID)
    .transform((s) => s as UUID),
  label: z.string(),
  variant: z.enum(VARIANTS),
  accelerator: z.string().optional(),
  endpoint: z.string(),
  proxyUrl: z.string(),
  token: z.string(),
  tokenExpiry: z.coerce.date(),
  dateAssigned: z.coerce.date(),
  kernelName: z.string().optional().default('python3'),
  note: z.string().optional(),
  /** Shells were left on the runtime, so `shell list` has to ask it. */
  hasShells: z.boolean().optional(),
});

export type StoredServer = z.infer<typeof StoredServerSchema>;

export function listStoredServers(): StoredServer[] {
  try {
    if (!fs.existsSync(SERVERS_FILE)) return [];
    const entries = z.array(z.unknown()).parse(JSON.parse(fs.readFileSync(SERVERS_FILE, 'utf-8')));
    // Parsed one by one: every write starts from this list, so failing as a
    // whole over one entry would erase the others.
    return entries.flatMap((entry, index) => {
      const server = StoredServerSchema.safeParse(entry);
      if (server.success) return [server.data];
      log.debug(`Skipping unreadable runtime record ${index}:`, server.error);
      return [];
    });
  } catch {
    return [];
  }
}

function writeServers(servers: StoredServer[]): void {
  fs.mkdirSync(PROFILE_DIR, { recursive: true, mode: 0o700 });
  // Replaced atomically: daemons and commands read this file concurrently, and
  // a reader that finds it half-written would take it for empty.
  const tmp = `${SERVERS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(servers, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SERVERS_FILE);
}

export function getStoredServer(id: UUID): StoredServer | undefined {
  return listStoredServers().find((s) => s.id === id);
}

export function storeServer(server: StoredServer): void {
  const existing = listStoredServers().filter((s) => s.id !== server.id);
  existing.push(server);
  writeServers(existing);
}

export function removeStoredServer(id: UUID): boolean {
  const servers = listStoredServers();
  const filtered = servers.filter((s) => s.id !== id);
  if (filtered.length === servers.length) return false;
  writeServers(filtered);
  return true;
}

export function updateServerNote(id: UUID, note: string | undefined): void {
  const servers = listStoredServers();
  const server = servers.find((s) => s.id === id);
  if (!server) throw new Error(`No local record for runtime ${id}.`);
  server.note = note;
  writeServers(servers);
}

export function updateServerHasShells(id: UUID, hasShells: boolean): void {
  const servers = listStoredServers();
  const server = servers.find((s) => s.id === id);
  if (!server) return;
  server.hasShells = hasShells;
  writeServers(servers);
}

export function updateServerToken(
  id: UUID,
  token: string,
  proxyUrl: string,
  tokenExpiry: Date,
): void {
  const servers = listStoredServers();
  const server = servers.find((s) => s.id === id);
  if (!server) return;
  server.token = token;
  server.proxyUrl = proxyUrl;
  server.tokenExpiry = tokenExpiry;
  writeServers(servers);
}

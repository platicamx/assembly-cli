import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { api, ApiError } from "./api.ts";
import { loadCredentials } from "./config.ts";
import { VERSION } from "./version.ts";

/**
 * Backup folder format (version 1). Plain files so anyone can read them:
 *
 *   manifest.json             what's inside, row counts and sha256 of every file
 *   db/<schema.table>.ndjson  one JSON object per row, exactly as stored
 *   storage/<bucket>/<path>   Storage files
 *   secrets.env               the app's integration keys (0600), if it has any
 *   LEEME.txt                 what this is and how to restore it
 *
 * `restore` checks every file against the manifest before touching anything.
 */
export const FORMAT = "assembly-backup";

export type TableEntry = {
	key: string;
	schema: string;
	name: string;
	columns: string[];
	primaryKey: string[];
	restore: boolean;
	rows: number;
	file: string;
	sha256: string;
};
export type FileEntry = {
	bucket: string;
	name: string;
	size: number;
	mimetype: string | null;
	owner: string | null;
	ownerId: string | null;
	userMetadata: unknown;
	file: string;
	sha256: string;
};
export type Sequence = { schema: string; name: string; lastValue: string | null };
export type Bucket = { id: string; name: string; public: boolean; fileSizeLimit: number | null; allowedMimeTypes: string[] | null };

export type Manifest = {
	format: typeof FORMAT;
	version: 1;
	createdAt: string;
	createdBy: string;
	cliVersion: string;
	app: {
		slug: string;
		company: string;
		ownerEmail: string;
		repoUrl: string | null;
		createdAt: string;
		createdBy: string;
		emailFrom: string | null;
	};
	/** Commit of main when the backup was taken: the code that matches this data */
	gitSha: string | null;
	supabase: { ref: string; postgres: string };
	migrations: string[];
	tables: TableEntry[];
	sequences: Sequence[];
	buckets: Bucket[];
	files: FileEntry[];
	secrets: { names: string[]; file: string | null };
};

/** What the service keeps to recognize this backup (shutdown/restore). */
export type BackupSummary = {
	createdAt: string;
	createdBy: string;
	tables: Record<string, number>;
	files: number;
	bytes: number;
	manifestSha256: string;
};

type Plan = {
	app: Manifest["app"];
	supabaseRef: string;
	postgres: string;
	migrations: string[];
	tables: Omit<TableEntry, "file" | "sha256">[];
	sequences: Sequence[];
	buckets: Bucket[];
	objects: number;
	objectBytes: number;
	secrets: string[];
	gitSha: string | null;
};
type StoredObject = Omit<FileEntry, "file" | "sha256">;

export type Progress = (message: string) => void;

/** ~/assembly-backups/<app>-20261106-1830: outside any repo, so it never ends up in a commit. */
export function defaultBackupDir(slug: string, now = new Date()) {
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
	return join(homedir(), "assembly-backups", `${slug}-${stamp}`);
}

export const formatBytes = (n: number) =>
	n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`;

/** Resolves inside root only: names come from the database and are never trusted as paths. */
function inside(root: string, ...parts: string[]) {
	const target = resolve(root, ...parts);
	if (!target.startsWith(root + sep)) throw new Error(`Nombre de archivo inválido: ${parts.join("/")}`);
	return target;
}

const tableFile = (key: string) => `db/${encodeURIComponent(key)}.ndjson`;

async function sha256File(path: string) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

/** Writes lines to a file while hashing them; respects backpressure. */
function hashedWriter(path: string) {
	const stream = createWriteStream(path, { mode: 0o600 });
	const hash = createHash("sha256");
	return {
		async write(text: string) {
			hash.update(text);
			if (!stream.write(text)) await new Promise<void>((r) => stream.once("drain", () => r()));
		},
		async close() {
			await new Promise<void>((res, rej) => stream.end((e?: Error | null) => (e ? rej(e) : res())));
			return hash.digest("hex");
		},
	};
}

/** Runs fn over items with at most n at a time. */
async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>) {
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(n, items.length) }, async () => {
			while (next < items.length) await fn(items[next++]);
		})
	);
}

const base = (slug: string) => `/api/cli/apps/${slug}/backup`;

const transient = (e: unknown) => e instanceof ApiError && (e.status === 0 || e.status >= 500);

/**
 * Backup reads are safe to repeat, so a slow or failed answer from the service or
 * Supabase is retried with backoff (3, 6, 12, 24 s) before giving up.
 * `attempt` lets the caller ask for less on each retry.
 */
async function retrying<T>(fn: (attempt: number) => Promise<T>, progress: Progress, label: string): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await fn(attempt);
		} catch (e) {
			if (attempt >= 4 || !transient(e)) throw e;
			progress(`${label} · reintentando (${attempt + 1}/4)`);
			await new Promise((r) => setTimeout(r, 3_000 * 2 ** attempt));
		}
	}
}

/**
 * Downloads a full backup of the app into `dir` (which must be new or empty)
 * and returns its summary. Doesn't change anything in the app.
 */
export async function takeBackup(slug: string, dir: string, progress: Progress): Promise<{ manifest: Manifest; summary: BackupSummary }> {
	const root = resolve(dir);
	const existing = await readdir(root).catch(() => null);
	if (existing?.length) throw new Error(`La carpeta ${root} ya existe y no está vacía`);
	try {
		return await writeBackup(slug, root, progress);
	} catch (e) {
		// A half-written backup must never be mistaken for a good one
		if (existing === null) await rm(root, { recursive: true, force: true });
		throw e;
	}
}

async function writeBackup(slug: string, root: string, progress: Progress): Promise<{ manifest: Manifest; summary: BackupSummary }> {
	await mkdir(join(root, "db"), { recursive: true, mode: 0o700 });
	await chmod(root, 0o700);
	// Defense in depth if someone creates it inside a repo: never commit users or keys
	await writeFile(join(root, ".gitignore"), "*\n");

	progress("Leyendo qué hay en la app");
	const createdAt = new Date().toISOString();
	const createdBy = (await loadCredentials())?.email ?? "desconocido";
	const plan = await retrying(() => api<Plan>(base(slug)), progress, "Leyendo qué hay en la app");

	// 1. Tables, page by page (the service returns at most ~4 MB per page)
	const tables: TableEntry[] = [];
	for (const t of plan.tables) {
		const file = tableFile(t.key);
		const out = hashedWriter(join(root, file));
		let offset = 0;
		let limit = 1000;
		while (true) {
			progress(`Tabla ${t.key} ${offset}/${t.rows}`);
			const { rows, done } = await retrying(
				(attempt) =>
					api<{ rows: string[]; done: boolean }>(base(slug), {
						method: "POST",
						// Smaller pages after a failure
						body: { action: "rows", table: t.key, offset, limit: attempt ? Math.max(50, limit >> attempt) : limit },
					}),
				progress,
				`Tabla ${t.key} ${offset}/${t.rows}`
			);
			for (const row of rows) await out.write(row + "\n");
			offset += rows.length;
			if (done || !rows.length) break;
			// Smaller pages when the service cut one by size, bigger while rows are small
			limit = rows.length < limit ? Math.max(50, rows.length) : Math.min(limit * 2, 5000);
		}
		tables.push({ ...t, rows: offset, file, sha256: await out.close() });
	}

	// 2. Storage files, through short-lived signed URLs straight from Supabase
	const objects: StoredObject[] = [];
	for (let offset = 0; offset < plan.objects; ) {
		const page = await retrying(
			() => api<{ objects: StoredObject[] }>(base(slug), { method: "POST", body: { action: "objects", offset, limit: 1000 } }),
			progress,
			"Lista de archivos"
		);
		if (!page.objects.length) break;
		objects.push(...page.objects);
		offset += page.objects.length;
	}
	const files: FileEntry[] = [];
	const storageRoot = join(root, "storage");
	let downloaded = 0;
	const byBucket = new Map<string, StoredObject[]>();
	for (const o of objects) byBucket.set(o.bucket, [...(byBucket.get(o.bucket) ?? []), o]);
	for (const [bucket, list] of byBucket) {
		for (let i = 0; i < list.length; i += 100) {
			const batch = list.slice(i, i + 100);
			const { urls } = await retrying(
				() =>
					api<{ urls: { name: string; url: string | null; error: string | null }[] }>(base(slug), {
						method: "POST",
						body: { action: "files", bucket, names: batch.map((o) => o.name) },
					}),
				progress,
				"Firmando descargas"
			);
			const urlOf = new Map(urls.map((u) => [u.name, u]));
			await pool(batch, 4, async (o) => {
				const signed = urlOf.get(o.name);
				if (!signed?.url) throw new Error(`No se pudo firmar ${bucket}/${o.name}: ${signed?.error ?? "sin URL"}`);
				const file = `storage/${bucket}/${o.name}`;
				const target = inside(storageRoot, bucket, o.name);
				await mkdir(dirname(target), { recursive: true, mode: 0o700 });
				const res = await fetch(signed.url, { signal: AbortSignal.timeout(10 * 60_000) });
				if (!res.ok || !res.body) throw new Error(`No se pudo descargar ${bucket}/${o.name} (${res.status})`);
				const hash = createHash("sha256");
				let size = 0;
				await pipeline(
					Readable.fromWeb(res.body as import("node:stream/web").ReadableStream),
					new Transform({
						transform(chunk, _, cb) {
							hash.update(chunk);
							size += chunk.length;
							cb(null, chunk);
						},
					}),
					createWriteStream(target, { mode: 0o600 })
				);
				if (o.size && size !== o.size) throw new Error(`${bucket}/${o.name}: se descargaron ${size} bytes de ${o.size}`);
				files.push({ ...o, size, file, sha256: hash.digest("hex") });
				progress(`Archivos ${++downloaded}/${objects.length}`);
			});
		}
	}

	// 3. Integration keys (same values `assembly env pull` puts in a .env)
	let secretsFile: string | null = null;
	if (plan.secrets.length) {
		progress("Llaves de la app");
		const { secrets } = await retrying(
			() => api<{ secrets: Record<string, string> }>(base(slug), { method: "POST", body: { action: "secrets" } }),
			progress,
			"Llaves de la app"
		);
		const lines = Object.entries(secrets).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
		secretsFile = "secrets.env";
		await writeFile(join(root, secretsFile), `# ${slug}: llaves de la app al ${createdAt}. No las compartas.\n${lines.join("\n")}\n`, { mode: 0o600 });
	}

	files.sort((a, b) => a.file.localeCompare(b.file));
	const manifest: Manifest = {
		format: FORMAT,
		version: 1,
		createdAt,
		createdBy,
		cliVersion: VERSION,
		app: plan.app,
		gitSha: plan.gitSha,
		supabase: { ref: plan.supabaseRef, postgres: plan.postgres },
		migrations: plan.migrations,
		tables,
		sequences: plan.sequences,
		buckets: plan.buckets,
		files,
		secrets: { names: plan.secrets, file: secretsFile },
	};
	const manifestText = JSON.stringify(manifest, null, "\t") + "\n";
	await writeFile(join(root, "manifest.json"), manifestText, { mode: 0o600 });
	await writeFile(join(root, "LEEME.txt"), readme(manifest));

	// 4. Read everything back from disk before anyone relies on it
	progress("Verificando el respaldo");
	const verified = await readBackup(root);
	return { manifest, summary: summarize(verified.manifest, verified.manifestSha256) };
}

export function summarize(manifest: Manifest, manifestSha256: string): BackupSummary {
	return {
		createdAt: manifest.createdAt,
		createdBy: manifest.createdBy,
		tables: Object.fromEntries(manifest.tables.map((t) => [t.key, t.rows])),
		files: manifest.files.length,
		bytes: manifest.files.reduce((n, f) => n + f.size, 0),
		manifestSha256,
	};
}

async function countLines(path: string) {
	let n = 0;
	const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
	for await (const line of lines) if (line) n++;
	return n;
}

/**
 * Opens a backup folder and checks every file against the manifest (sha256,
 * row counts, sizes). Throws on the first difference.
 */
export async function readBackup(dir: string) {
	const root = resolve(dir);
	const manifestPath = join(root, "manifest.json");
	const text = await readFile(manifestPath, "utf8").catch(() => {
		throw new Error(`No hay un manifest.json en ${root}; ¿es la carpeta de un respaldo de Assembly?`);
	});
	const manifest = JSON.parse(text) as Manifest;
	if (manifest.format !== FORMAT || manifest.version !== 1) throw new Error("La carpeta no es un respaldo de Assembly compatible");

	for (const t of manifest.tables) {
		const path = inside(root, t.file);
		if ((await sha256File(path)) !== t.sha256) throw new Error(`${t.file} cambió o está dañado`);
		const lines = await countLines(path);
		if (lines !== t.rows) throw new Error(`${t.file}: ${lines} filas, el manifest dice ${t.rows}`);
	}
	for (const f of manifest.files) {
		const path = inside(root, f.file);
		const info = await stat(path).catch(() => null);
		if (!info || info.size !== f.size) throw new Error(`${f.file} falta o cambió de tamaño`);
		if ((await sha256File(path)) !== f.sha256) throw new Error(`${f.file} cambió o está dañado`);
	}
	let secrets: Record<string, string> = {};
	if (manifest.secrets.file) {
		const raw = await readFile(inside(root, manifest.secrets.file), "utf8").catch(() => null);
		if (raw === null) throw new Error(`Falta ${manifest.secrets.file}`);
		secrets = parseSecrets(raw);
	}
	return { root, manifest, manifestSha256: createHash("sha256").update(text).digest("hex"), secrets };
}

function parseSecrets(raw: string) {
	const out: Record<string, string> = {};
	for (const line of raw.split("\n")) {
		if (!line.trim() || line.startsWith("#")) continue;
		const i = line.indexOf("=");
		if (i < 1) continue;
		const value = line.slice(i + 1);
		out[line.slice(0, i)] = value.startsWith('"') ? (JSON.parse(value) as string) : value;
	}
	return out;
}

/** Rows of a table file in chunks of at most `maxBytes` (for the restore uploads). */
export async function* tableChunks(root: string, t: TableEntry, maxBytes = 2_000_000) {
	const lines = createInterface({ input: createReadStream(inside(root, t.file)), crlfDelay: Infinity });
	let chunk: string[] = [];
	let bytes = 0;
	for await (const line of lines) {
		if (!line) continue;
		const size = Buffer.byteLength(line);
		if (chunk.length && bytes + size > maxBytes) {
			yield chunk;
			chunk = [];
			bytes = 0;
		}
		chunk.push(line);
		bytes += size;
	}
	if (chunk.length) yield chunk;
}

export const filePath = (root: string, f: FileEntry) => inside(root, f.file);

function readme(m: Manifest) {
	const rows = m.tables.reduce((n, t) => n + t.rows, 0);
	const users = m.tables.find((t) => t.key === "auth.users")?.rows ?? 0;
	return `Respaldo de la app ${m.app.slug} (${m.app.company})
Tomado el ${m.createdAt} por ${m.createdBy} con assembly ${m.cliVersion}.

Contiene:
  - ${m.tables.length} tablas, ${rows} filas (db/, un objeto JSON por fila)
  - ${users} usuarios con sus contraseñas cifradas (pueden volver a entrar con la misma)
  - ${m.files.length} archivos de Storage (storage/)
  - ${m.secrets.names.length ? `llaves de la app: ${m.secrets.names.join(", ")} (secrets.env)` : "sin llaves de integraciones"}
  - código: ${m.app.repoUrl ?? "—"} en el commit ${m.gitSha ?? "—"}

Para volver a subir la app:
  assembly restore ${m.app.slug} --from "<esta carpeta>"

Guárdalo en un lugar seguro: tiene datos personales y llaves. No lo subas a un repo.
`;
}

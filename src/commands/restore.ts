import { readFile } from "node:fs/promises";
import * as p from "@clack/prompts";
import { api, ApiError, type App } from "../api.ts";
import { filePath, readBackup, summarize, tableChunks, type FileEntry, type Manifest } from "../backup.ts";
import { provision } from "../provision.ts";
import { bold, cyan, dim, fail, green, handleError, spinner, unwrap } from "../util.ts";
import { describeBackup } from "./backup.ts";
import { printApp } from "./status.ts";

/**
 * `assembly restore <app> --from <folder>`: brings a shut-down app back.
 * The service recreates Supabase, Cloud Run, keys and email and runs the repo's
 * migrations; then this loads the backup (tables, users, files) and the deploy
 * finishes. Ctrl+C is safe: run it again and it resumes (the data load starts over).
 */
export async function restore(slug: string, opts: { from?: string; force: boolean; yes: boolean }) {
	if (!opts.from) fail("Falta la carpeta del respaldo.", `Uso: assembly restore ${slug} --from <carpeta>`);
	const resume = `assembly restore ${slug} --from "${opts.from}"`;

	// 1. The backup must be intact before anything is created
	const s = spinner();
	s.start("Verificando el respaldo");
	let backup: Awaited<ReturnType<typeof readBackup>>;
	try {
		backup = await readBackup(opts.from);
	} catch (e) {
		s.error("El respaldo no sirve");
		fail((e as Error).message);
	}
	const { manifest } = backup;
	if (manifest.app.slug !== slug) fail(`Ese respaldo es de ${manifest.app.slug}, no de ${slug}.`);
	s.stop(`${green("✓")} Respaldo íntegro ${dim(`(${manifest.createdAt})`)}`);

	let app: App;
	try {
		app = await api<App>(`/api/cli/apps/${slug}`);
	} catch (e) {
		handleError(e);
	}

	// 2. Start (or resume) the restore
	if (app.status === "shutdown") {
		p.note(describeBackup(manifest, backup.root), `Restaurar ${slug}`);
		p.log.message(
			dim(
				"Se crea un proyecto nuevo de Supabase (≈ $10 USD/mes) y la app vuelve a la misma URL.\n" +
					"Las sesiones no se guardan: cada quien vuelve a iniciar sesión con su contraseña de siempre."
			)
		);
		if (!opts.yes && process.stdin.isTTY) {
			const go = unwrap(await p.confirm({ message: `¿Volver a subir ${slug}?`, initialValue: true }));
			if (!go) return;
		}
		try {
			({ app } = await api<{ app: App }>(`/api/cli/apps/${slug}/restore`, {
				method: "POST",
				body: {
					action: "start",
					backup: summarize(manifest, backup.manifestSha256),
					secrets: backup.secrets,
					force: opts.force,
				},
			}));
		} catch (e) {
			handleError(e);
		}
	} else if (app.restoring) {
		p.log.info(`Retomando la restauración de ${bold(slug)}.`);
	} else {
		fail(`${slug} no está apagada.`, "Solo se restauran apps apagadas con assembly shutdown.");
	}

	// 3. Same step machine as create; the data goes in right after the migrations
	const { app: finished } = await provision(app, {
		resume,
		onNeedsData: () => loadData(slug, backup.root, manifest),
	});

	printApp(finished);
	const users = manifest.tables.find((t) => t.key === "auth.users")?.rows ?? 0;
	p.outro(
		`${green("Listo.")} ${bold(slug)} está de vuelta con ${users} usuarios y sus datos del ${manifest.createdAt.slice(0, 10)}.\n\n` +
			`   ${dim("La base de datos es nueva: para trabajar en local vuelve a correr")} assembly env pull ${slug}\n` +
			`   ${dim("Los agentes conectados por MCP tienen que volver a conectarse.")}`
	);
}

const restoreCall = (slug: string, body: Record<string, unknown>) => api(`/api/cli/apps/${slug}/restore`, { method: "POST", body });

/** Loads tables, sequences and Storage files into the new database. Starts clean every time, so it can be re-run. */
async function loadData(slug: string, root: string, m: Manifest) {
	const s = spinner();
	s.start("Preparando la base nueva");
	try {
		await restoreCall(slug, { action: "prepare", tables: m.tables.map((t) => t.key), migrations: m.migrations });

		const tables = m.tables.filter((t) => t.restore && t.rows);
		const total = tables.reduce((n, t) => n + t.rows, 0);
		let loaded = 0;
		for (const t of tables) {
			for await (const rows of tableChunks(root, t)) {
				s.message(`Cargando ${t.key} ${dim(`(${loaded}/${total} filas)`)}`);
				await restoreCall(slug, { action: "rows", table: t.key, columns: t.columns, rows });
				loaded += rows.length;
			}
		}
		await restoreCall(slug, { action: "sequences", sequences: m.sequences });
		s.stop(`${green("✓")} ${loaded} filas en ${tables.length} tablas`);

		if (m.files.length) await loadFiles(slug, root, m);
		await restoreCall(slug, { action: "data-done" });
	} catch (e) {
		s.error("No se pudieron cargar los datos");
		throw e;
	}
}

async function loadFiles(slug: string, root: string, m: Manifest) {
	const s = spinner();
	s.start("Subiendo archivos");
	await restoreCall(slug, { action: "buckets", buckets: m.buckets });
	const byBucket = new Map<string, FileEntry[]>();
	for (const f of m.files) byBucket.set(f.bucket, [...(byBucket.get(f.bucket) ?? []), f]);
	let done = 0;
	for (const [bucket, list] of byBucket) {
		for (let i = 0; i < list.length; i += 100) {
			const batch = list.slice(i, i + 100);
			const { urls } = await restoreCall(slug, { action: "sign-uploads", bucket, names: batch.map((f) => f.name) }) as {
				urls: { name: string; url: string }[];
			};
			const urlOf = new Map(urls.map((u) => [u.name, u.url]));
			let next = 0;
			await Promise.all(
				Array.from({ length: Math.min(4, batch.length) }, async () => {
					while (next < batch.length) {
						const f = batch[next++];
						const res = await fetch(urlOf.get(f.name)!, {
							method: "PUT",
							headers: {
								"content-type": f.mimetype ?? "application/octet-stream",
								"cache-control": "max-age=3600",
								"x-upsert": "true",
							},
							body: await readFile(filePath(root, f)),
							signal: AbortSignal.timeout(10 * 60_000),
						});
						if (!res.ok) throw new ApiError(res.status, `No se pudo subir ${bucket}/${f.name}: ${(await res.text()).slice(0, 200)}`);
						s.message(`Subiendo archivos ${dim(`(${++done}/${m.files.length})`)}`);
					}
				})
			);
		}
	}
	for (let i = 0; i < m.files.length; i += 500) {
		await restoreCall(slug, { action: "owners", objects: m.files.slice(i, i + 500) });
	}
	s.stop(`${green("✓")} ${m.files.length} archivos`);
}

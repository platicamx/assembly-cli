import { resolve } from "node:path";
import * as p from "@clack/prompts";
import { api, ApiError, type App } from "../api.ts";
import { defaultBackupDir, takeBackup } from "../backup.ts";
import { bold, cyan, dim, fail, green, handleError, spinner, unwrap } from "../util.ts";
import { describeBackup } from "./backup.ts";

/**
 * `assembly shutdown <app>`: backs the app up on this machine and turns it off
 * so it costs nothing. Order matters:
 *   1. close the app to the public (nothing changes during the backup)
 *   2. full backup, read back from disk and verified
 *   3. the service checks the backup matches the database row for row, then deletes
 *      Supabase, Cloud Run and the secrets and archives the repo
 * If anything fails before 3, the app is reopened and nothing is deleted.
 */
export async function shutdown(slug: string, opts: { out?: string; yes: boolean }) {
	let app: App;
	try {
		app = await api<App>(`/api/cli/apps/${slug}`);
	} catch (e) {
		handleError(e);
	}
	if (app.status === "shutdown") fail(`${slug} ya está apagada.`, `Para volver a subirla: assembly restore ${slug} --from <carpeta>`);
	if (app.status !== "ready") fail(`${slug} todavía se está creando o restaurando.`);

	const dir = resolve(opts.out ?? defaultBackupDir(slug));
	p.log.warn(
		[
			`Esto apaga ${bold(slug)} para que deje de costar:`,
			`  1. La cierra al público (${app.url})`,
			`  2. Guarda un respaldo completo en ${cyan(dir)}`,
			`  3. Borra el proyecto de Supabase, el servicio de Cloud Run y sus secretos`,
			`  4. Archiva el repo (el código queda igual que los datos)`,
			"",
			`Se vuelve a subir con: ${cyan(`assembly restore ${slug} --from <carpeta>`)}`,
			dim("Sin el respaldo no hay forma de recuperar los datos: guárdalo bien."),
		].join("\n")
	);
	if (!opts.yes) {
		if (!process.stdin.isTTY) fail("Falta confirmar.", `Uso: assembly shutdown ${slug} --yes`);
		const typed = unwrap(await p.text({ message: `Escribe ${bold(slug)} para confirmar` }));
		if (typed !== slug) fail("No coincide; no se tocó nada.");
	}

	const s = spinner();
	const call = (body: Record<string, unknown>) => api(`/api/cli/apps/${slug}/shutdown`, { method: "POST", body });

	// 1 + 2: freeze and back up; any failure reopens the app
	s.start("Cerrando la app al público");
	let result: Awaited<ReturnType<typeof takeBackup>>;
	try {
		await call({ action: "freeze" });
		s.message("Respaldando");
		result = await takeBackup(slug, dir, (m) => s.message(m));
	} catch (e) {
		s.error("No se pudo respaldar; no se borró nada");
		await call({ action: "unfreeze" }).catch(() => {});
		p.log.message(dim("La app volvió a abrirse al público."));
		if (e instanceof ApiError) handleError(e);
		fail((e as Error).message);
	}
	s.stop(`${green("✓")} Respaldo listo y verificado`);
	p.note(describeBackup(result.manifest, dir), "Respaldo");

	// 3: the service double-checks the counts before deleting anything
	s.start("Apagando: borrando Supabase, Cloud Run y secretos");
	try {
		await call({ action: "finish", confirm: slug, backup: result.summary });
	} catch (e) {
		s.error("No se pudo terminar de apagar");
		p.log.message(
			dim(
				`El respaldo ya está en ${dir}. La app quedó cerrada al público.\n` +
					`Vuelve a correr ${`assembly shutdown ${slug}`} (con otra carpeta) para terminar.`
			)
		);
		handleError(e);
	}
	s.stop(`${green("✓")} ${bold(slug)} apagada`);
	p.outro(
		`${green("Listo.")} Ya no cuesta nada. Para volver a subirla:\n\n   ${dim("$")} assembly restore ${slug} --from "${dir}"\n\n` +
			`   ${dim("Guarda esa carpeta (p. ej. en Drive): sin ella no hay forma de recuperar los datos.")}`
	);
}

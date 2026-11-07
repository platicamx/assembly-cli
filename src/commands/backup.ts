import { resolve } from "node:path";
import * as p from "@clack/prompts";
import { ApiError } from "../api.ts";
import { defaultBackupDir, formatBytes, takeBackup, type Manifest } from "../backup.ts";
import { bold, cyan, dim, fail, green, handleError, spinner } from "../util.ts";

/** What a backup holds, in a few lines (shared with shutdown). */
export function describeBackup(m: Manifest, dir: string) {
	const rows = m.tables.reduce((n, t) => n + t.rows, 0);
	const users = m.tables.find((t) => t.key === "auth.users")?.rows ?? 0;
	const bytes = m.files.reduce((n, f) => n + f.size, 0);
	return [
		`${bold("Carpeta:")}   ${cyan(dir)}`,
		`${bold("Usuarios:")}  ${users} ${dim("(con sus contraseñas)")}`,
		`${bold("Datos:")}     ${m.tables.length} tablas, ${rows} filas`,
		`${bold("Archivos:")}  ${m.files.length}${m.files.length ? dim(` (${formatBytes(bytes)})`) : ""}`,
		`${bold("Llaves:")}    ${m.secrets.names.length ? m.secrets.names.join(", ") : dim("ninguna")}`,
		`${bold("Código:")}    ${m.gitSha ? m.gitSha.slice(0, 7) : "—"} ${dim(m.app.repoUrl ?? "")}`,
	].join("\n");
}

/** `assembly backup <app>`: full backup on this machine. Changes nothing in the app. */
export async function backup(slug: string, opts: { out?: string }) {
	const dir = resolve(opts.out ?? defaultBackupDir(slug));
	const s = spinner();
	s.start(`Respaldando ${slug}`);
	try {
		const { manifest } = await takeBackup(slug, dir, (m) => s.message(m));
		s.stop(`${green("✓")} Respaldo de ${bold(slug)} listo y verificado`);
		p.note(describeBackup(manifest, dir), "Respaldo");
		p.log.message(
			dim(
				"Tiene datos personales y llaves: guárdalo en un lugar seguro y no lo subas a un repo.\n" +
					"La app sigue funcionando; si cambia algo después, este respaldo no lo tiene."
			)
		);
	} catch (e) {
		s.error("No se pudo respaldar");
		if (e instanceof ApiError) handleError(e);
		fail((e as Error).message);
	}
}

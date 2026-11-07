import * as p from "@clack/prompts";
import { api, ApiError, type App } from "./api.ts";
import { cyan, dim, fail, handleError, red, sleep, spinner } from "./util.ts";

const seconds = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);

export type ProvisionOptions = {
	/** Command that resumes this run (shown on Ctrl+C and on errors) */
	resume: string;
	/** Restore: called when the service needs the backup's data loaded (after the migrations) */
	onNeedsData?: (app: App) => Promise<void>;
};

/**
 * Drives the server-side state machine (create and restore), one step per
 * request. Ctrl+C is safe: re-run the same command to resume.
 */
export async function provision(app: App, opts: ProvisionOptions) {
	const s = spinner();
	let ownerPassword: string | null | undefined;
	const doneSteps = new Set(app.steps.filter((x) => x.status === "done").map((x) => x.name));
	const current = (a: App) => a.steps.find((x) => x.status !== "done");
	const total = app.steps.length;
	const progress = (a: App) => dim(`[${a.steps.filter((x) => x.status === "done").length + 1}/${total}]`);
	let stepStarted = Date.now();

	process.once("SIGINT", () => {
		s.stop(dim("Pausado"));
		p.log.info(`Nada se perdió. Retoma con: ${cyan(opts.resume)}`);
		process.exit(130);
	});

	for (const step of app.steps) if (step.status === "done") p.log.success(dim(step.label));
	s.start(`${progress(app)} ${current(app)?.label ?? "Terminando"}`);

	while (true) {
		let res: { app: App; wait: number; error: string | null; needs?: "data" | null; ownerPassword?: string | null };
		try {
			res = await api(`/api/cli/apps/${app.slug}/advance`, { method: "POST" });
		} catch (e) {
			// Transient network/service errors: keep going
			if (e instanceof ApiError && (e.status === 0 || e.status >= 500)) {
				s.message(`${progress(app)} ${current(app)?.label} ${dim("· reintentando…")}`);
				await sleep(5_000);
				continue;
			}
			s.error("Error");
			handleError(e);
		}
		app = res.app;
		if (res.ownerPassword !== undefined) ownerPassword = res.ownerPassword;

		for (const step of app.steps) {
			if (step.status === "done" && !doneSteps.has(step.name)) {
				doneSteps.add(step.name);
				s.stop(`${step.label} ${dim(seconds(Date.now() - stepStarted))}`);
				stepStarted = Date.now();
				if (current(app)) s.start(`${progress(app)} ${current(app)!.label}`);
			}
		}

		if (res.error) {
			s.error(red(`${current(app)?.label ?? "Paso"}: ${res.error}`));
			fail("Se detuvo en este paso.", `Corrige el problema y vuelve a correr: ${opts.resume}`);
		}
		if (app.status === "ready") break;

		if (res.needs === "data") {
			if (!opts.onNeedsData) fail("Esta app se está restaurando.", `Sigue con: ${opts.resume}`);
			s.stop(`${progress(app)} ${current(app)?.label}`);
			try {
				await opts.onNeedsData(app);
			} catch (e) {
				if (e instanceof ApiError) fail(e.message, `Cuando lo corrijas, vuelve a correr: ${opts.resume}`);
				throw e;
			}
			s.start(`${progress(app)} ${current(app)?.label}`);
			continue;
		}

		s.message(`${progress(app)} ${current(app)?.label} ${dim(seconds(Date.now() - stepStarted))}`);
		await sleep(res.wait * 1000);
	}
	return { app, ownerPassword };
}

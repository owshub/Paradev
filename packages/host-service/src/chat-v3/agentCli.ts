import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { getBinDir } from "@superset/agent-setup";
import { coerce, gte } from "semver";
import { UNGATED_VERSION } from "./acpCatalogue";

const execFileAsync = promisify(execFile);

const VERSION_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 60_000;

export type AgentCli = {
	command: string;
	version: string;
	env: NodeJS.ProcessEnv;
};

export function isExecutableFile(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

const WIN32_DIRECT_EXEC_EXTENSIONS = [".exe", ".com"];

// npm-installed agents (the install method our own error message recommends)
// land on PATH as `.cmd` shims, never as `.exe`. Upstream only looked for
// direct-exec extensions, so an npm-installed claude/codex/gemini was
// reported "not found" no matter how new it was. `.cmd`/`.bat` rank last:
// a real `.exe` (native installer) still wins when both exist.
const WIN32_SCRIPT_EXTENSIONS = [".cmd", ".bat"];

function candidateNames(binary: string): string[] {
	if (process.platform !== "win32") return [binary];
	return [...WIN32_DIRECT_EXEC_EXTENSIONS, ...WIN32_SCRIPT_EXTENSIONS].map(
		(ext) => binary + ext,
	);
}

function isScriptShim(command: string): boolean {
	if (process.platform !== "win32") return false;
	const lower = command.toLowerCase();
	return WIN32_SCRIPT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function findOnPath(
	binary: string,
	env: NodeJS.ProcessEnv,
): string | null {
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		for (const name of candidateNames(binary)) {
			if (isExecutableFile(join(dir, name))) return join(dir, name);
		}
	}
	return null;
}

function supersetWrapper(binary: string): string | null {
	if (process.platform === "win32") return null;
	const wrapper = join(getBinDir(), binary);
	return isExecutableFile(wrapper) ? wrapper : null;
}

export function agentCliCommand(
	binary: string,
	env: NodeJS.ProcessEnv,
): string {
	return supersetWrapper(binary) ?? findOnPath(binary, env) ?? binary;
}

const cache = new Map<string, { at: number; version: string | null }>();

function parseVersion(output: string): string | null {
	return output.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0] ?? null;
}

async function probeVersion(
	command: string,
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
): Promise<string | null> {
	const hit = cache.get(command);
	if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.version;
	let version: string | null = null;
	try {
		// Node cannot execFile a `.cmd`/`.bat` directly (it is a batch script,
		// not a binary); route those through cmd.exe like a shell would.
		const { stdout, stderr } = isScriptShim(command)
			? await execFileAsync("cmd.exe", ["/c", command, "--version"], {
					env,
					timeout: VERSION_TIMEOUT_MS,
					signal,
				})
			: await execFileAsync(command, ["--version"], {
					env,
					timeout: VERSION_TIMEOUT_MS,
					signal,
				});
		version = parseVersion(stdout) ?? parseVersion(stderr);
	} catch {
		version = null;
	}
	if (!signal?.aborted) cache.set(command, { at: Date.now(), version });
	return version;
}

export function clearAgentCliCache(): void {
	cache.clear();
}

export function agentCliUnsupported(options: {
	binary: string;
	minVersion: string;
	found: string | null;
	upgrade?: string;
}): string {
	const upgrade = options.upgrade ? ` Upgrade with: ${options.upgrade}` : "";
	const wanted =
		UNGATED_VERSION === options.minVersion
			? ""
			: ` ${options.minVersion} or newer`;
	if (!options.found) {
		return (
			`${options.binary} was not found, so this chat cannot start. Install` +
			` ${options.binary}${wanted} and make sure it is on your PATH.${upgrade}`
		);
	}
	return `${options.binary} ${options.minVersion} or newer is needed for chat, and ${options.found} is installed.${upgrade}`;
}

function meetsFloor(found: string, minVersion: string): boolean {
	if (minVersion === UNGATED_VERSION) return true;
	const coerced = coerce(found);
	return !coerced || gte(coerced, minVersion);
}

export async function resolveAgentCli(options: {
	binary: string;
	minVersion: string;
	upgrade?: string;
	env: () => Promise<NodeJS.ProcessEnv>;
	signal?: AbortSignal;
}): Promise<AgentCli> {
	const env = await options.env();
	options.signal?.throwIfAborted();
	const command = agentCliCommand(options.binary, env);
	const found = await probeVersion(command, env, options.signal);
	if (!found || !meetsFloor(found, options.minVersion)) {
		throw new Error(agentCliUnsupported({ ...options, found }));
	}
	return { command, env, version: found };
}

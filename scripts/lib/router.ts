// Router runs (add-router-track R3): copperhead's `route` command driven as a
// subprocess in the sandbox, the way a user runs it. No model is called and
// no network is reached. The evidence is the transcript copperhead writes
// (`run-start`, `router`, `run-end`), never its stdout (STANDARD.md section 4).

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { spawnCapped, type AgentRunResult } from './agent.ts';

export interface RouterRunOptions {
  sandboxDir: string;
  /** copperhead's dist/cli.js. */
  cli: string;
  wallClockMs: number;
  /** copperhead's output, for debugging. Never evidence. */
  logFile: string;
  env?: NodeJS.ProcessEnv | undefined;
}

/** `copperhead route --write --json` in the sandbox, under the task's wall-clock cap. */
export function runRouter(opts: RouterRunOptions): Promise<AgentRunResult> {
  return spawnCapped([opts.cli, '--repo', opts.sandboxDir, '--plain', '--json', 'route', '--write'], opts);
}

/** The router jar copperhead will run: COPPERHEAD_FREEROUTING_JAR, else router.freeroutingJar in the sandbox config. */
export function routerJar(sandboxDir: string, env: NodeJS.ProcessEnv): string | null {
  const fromEnv = env['COPPERHEAD_FREEROUTING_JAR']?.trim();
  if (fromEnv) return fromEnv;
  const config = path.join(sandboxDir, '.copperhead', 'config.json');
  if (!existsSync(config)) return null;
  const jar = (JSON.parse(readFileSync(config, 'utf8')) as { router?: { freeroutingJar?: string } }).router?.freeroutingJar;
  return jar?.trim() || null;
}

/** sha256 of the router jar, part of the router stamp (R7); null when it is not there. */
export function jarSha256(jar: string | null): string | null {
  if (jar === null || !existsSync(jar)) return null;
  return createHash('sha256').update(readFileSync(jar)).digest('hex');
}

/** The Java major version copperhead's router will run on (JAVA_HOME's java, else PATH's); null when none runs. */
export function javaMajor(env: NodeJS.ProcessEnv): number | null {
  const home = env['JAVA_HOME']?.trim();
  const java = home && existsSync(path.join(home, 'bin', 'java')) ? path.join(home, 'bin', 'java') : 'java';
  // java prints its version to stderr
  const r = spawnSync(java, ['-version'], { encoding: 'utf8', env });
  return r.error ? null : majorOf(`${r.stderr ?? ''}${r.stdout ?? ''}`);
}

/** `openjdk version "25.0.5.1"` -> 25, `java version "1.8.0_392"` -> 8; null otherwise. */
export function majorOf(output: string): number | null {
  const m = /version "(\d+)(?:\.(\d+))?/.exec(output);
  if (!m) return null;
  const first = Number(m[1]);
  return first === 1 && m[2] ? Number(m[2]) : first;
}

/** `router:<engine>-<version>`, the run's subject id in `run.model` (R3). */
export function routerSubject(engine: string, version: string | null): string {
  return `router:${engine}${version ? `-${version}` : ''}`;
}

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import path from "node:path";
import type { ReplayTrace } from "./contracts.ts";

interface ReplayBundleFile {
  uri: string;
  sha256: string;
}

interface ReplayBundleManifest {
  schemaVersion: 1;
  traceFile: "trace.json";
  files: readonly ReplayBundleFile[];
}

export interface LoadedReplayBundle {
  trace: ReplayTrace;
  evidenceDirectory: string;
}

export async function exportReplayBundle(
  trace: ReplayTrace,
  evidenceDirectory: string,
  destinationDirectory: string,
): Promise<void> {
  const files = collectEvidenceUris(trace);
  await mkdir(destinationDirectory, { recursive: true });
  const manifestFiles: ReplayBundleFile[] = [];

  for (const uri of files) {
    const sourcePath = resolveEvidencePath(evidenceDirectory, uri);
    const bytes = await readFile(sourcePath);
    const destinationPath = resolveEvidencePath(destinationDirectory, uri);
    await mkdir(path.dirname(destinationPath), { recursive: true });
    await copyFile(sourcePath, destinationPath);
    manifestFiles.push({ uri, sha256: sha256(bytes) });
  }

  const manifest: ReplayBundleManifest = {
    schemaVersion: 1,
    traceFile: "trace.json",
    files: manifestFiles,
  };
  await writeFile(
    path.join(destinationDirectory, "trace.json"),
    `${stringifyPortable(trace)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(destinationDirectory, "manifest.json"),
    `${stringifyPortable(manifest)}\n`,
    "utf8",
  );
}

export async function loadReplayBundle(
  directory: string,
): Promise<LoadedReplayBundle> {
  const manifest = JSON.parse(
    await readFile(path.join(directory, "manifest.json"), "utf8"),
  ) as ReplayBundleManifest;
  if (
    manifest.schemaVersion !== 1 ||
    manifest.traceFile !== "trace.json" ||
    !Array.isArray(manifest.files)
  ) {
    throw new TypeError("Invalid replay bundle manifest");
  }

  for (const file of manifest.files) {
    const bytes = await readFile(resolveEvidencePath(directory, file.uri));
    if (sha256(bytes) !== file.sha256) {
      throw new Error(`Evidence integrity check failed for ${file.uri}`);
    }
  }

  const trace = JSON.parse(
    await readFile(path.join(directory, manifest.traceFile), "utf8"),
  ) as ReplayTrace;
  if (collectEvidenceUris(trace).join("\n") !== manifest.files.map(({ uri }) => uri).join("\n")) {
    throw new Error("Replay bundle evidence list does not match the trace");
  }
  return { trace, evidenceDirectory: directory };
}

export async function readEvidence(
  bundle: LoadedReplayBundle,
  uri: string,
): Promise<Buffer> {
  return readFile(resolveEvidencePath(bundle.evidenceDirectory, uri));
}

function collectEvidenceUris(trace: ReplayTrace): string[] {
  const uris = new Set<string>();
  for (const step of trace.steps) {
    if (step.input.kind !== "event") continue;
    const evidence = step.input.event.payload.evidence;
    if (evidence !== undefined) {
      resolveEvidencePath(".", evidence.uri);
      uris.add(evidence.uri);
    }
  }
  return [...uris].sort();
}

function resolveEvidencePath(directory: string, uri: string): string {
  if (path.isAbsolute(uri) || uri.includes("\\")) {
    throw new TypeError("Evidence URIs must be relative POSIX paths");
  }
  const segments = uri.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new TypeError("Evidence URI contains an invalid path segment");
  }
  return path.resolve(directory, ...segments);
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function stringifyPortable(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/[^\x00-\x7f]/g, (character) =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

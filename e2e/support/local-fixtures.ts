import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function runLocalFixtureCommand(args: string[]) {
  const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
  const statePath = resolve(
    repositoryRoot,
    process.env.PROGRAM_CUE_E2E_STATE?.trim() || ".wrangler/e2e-state",
  );
  if (
    dirname(statePath) !== join(repositoryRoot, ".wrangler") ||
    !/^e2e-state(?:-[A-Za-z0-9._-]+)?$/.test(basename(statePath))
  )
    throw new Error("Fixtures require an isolated local E2E state directory");
  execFileSync(
    process.execPath,
    [
      join(repositoryRoot, "node_modules/wrangler/bin/wrangler.js"),
      ...args,
      "--local",
      "--persist-to",
      statePath,
      "-c",
      "wrangler.demo.jsonc",
    ],
    { cwd: repositoryRoot, stdio: "pipe", timeout: 30_000 },
  );
}

// Model an already scanned upload in local D1. No file transfer or provider
// scan is performed by this editor test.
export function seedApplicantVideo(submissionId: string) {
  if (!/^[a-zA-Z0-9-]+$/.test(submissionId))
    throw new Error("Invalid fixture submission ID");
  const asset = randomUUID();
  const version = randomUUID();
  runLocalFixtureCommand([
    "d1",
    "execute",
    "program-cue-db",
    "--command",
    `INSERT INTO file_assets(id,event_id,owner_person_id,target_type,target_id,asset_kind,status)
      SELECT '${asset}',event_id,submitter_person_id,'submission',id,'video','pending'
      FROM submissions WHERE id='${submissionId}' AND status='draft';
     INSERT INTO file_versions(id,event_id,asset_id,version_number,object_key,original_filename,declared_content_type,detected_content_type,size_bytes,object_etag,upload_status,signature_status,scan_status,uploaded_at,scanned_at,released_at,created_by_person_id)
      SELECT '${version}',event_id,id,1,'browser-fixtures/${version}.mp4','video.mp4','video/mp4','video/mp4',1024,'fixture','uploaded','valid','clean',unixepoch(),unixepoch(),unixepoch(),owner_person_id
      FROM file_assets WHERE id='${asset}';
     UPDATE file_assets SET current_version_id='${version}',status='active' WHERE id='${asset}';`,
  ]);
  return version;
}

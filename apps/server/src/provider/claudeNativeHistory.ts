// The SDK reads process-wide configuration and cannot accept a per-call
// CLAUDE_CONFIG_DIR. A disposable worker gives it a private environment;
// mutating process.env here could delete another account's transcript.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createRequire } from "node:module";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { pathToFileURL } from "node:url";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { Worker } from "node:worker_threads";
import * as Effect from "effect/Effect";
import type { NativeRemoval } from "./nativeHistory.ts";

const removeInProfile = `
const { workerData, parentPort } = require("node:worker_threads");
const { lstat, realpath } = require("node:fs/promises");
const { join } = require("node:path");
async function remove() {
 const { root, project, id, sdk, cwd } = workerData;
 const projects=join(root,"projects");
 const directory=join(projects,project);
 for(const part of [root,projects,directory]){
   if(!(await lstat(part)).isDirectory())return "changed";
 }
 const file=join(directory,id+".jsonl");
 const stat=await lstat(file);
 // Empty files can make the SDK continue looking at other worktrees.
 if(!stat.isFile() || stat.nlink!==1 || !stat.size)return "changed";
 const children=await lstat(join(directory,id)).catch(err=>{if(err.code!=="ENOENT")throw err});
 if(children && !children.isDirectory())return "changed";
 const {deleteSession}=await import(sdk);
 // Both the preflight and the SDK must refer to the original project.
 // A removed working directory is fine, a redirected one is not.
 const current=await realpath(cwd).catch(err=>{if(err.code==="ENOENT")return cwd;throw err});
 if((process.platform==="darwin"?current.normalize("NFC"):current)!==cwd)return "changed";
 await deleteSession(id,{dir:cwd});
 try{await lstat(file)}catch(error){if(error.code==="ENOENT")return "removed"}
 return "unconfirmed";
}
remove().then(value=>parentPort.postMessage(value),()=>parentPort.postMessage("unconfirmed"));
`;

export const deleteClaudeHistory = (data: {
  root: string;
  project: string;
  id: string;
  cwd: string;
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const worker = yield* Effect.acquireRelease(
        Effect.try(
          () =>
            new Worker(removeInProfile, {
              eval: true,
              execArgv: [],
              env: { CLAUDE_CONFIG_DIR: data.root },
              workerData: {
                ...data,
                sdk: pathToFileURL(
                  createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"),
                ).href,
              },
              stdout: true,
              stderr: true,
            }),
        ),
        (child) => Effect.promise(() => child.terminate()),
      );
      worker.stdout.resume();
      worker.stderr.resume();
      return yield* Effect.callback<NativeRemoval>((resume) => {
        const unknown = () => resume(Effect.succeed("unconfirmed"));
        worker.once("error", unknown);
        worker.once("exit", unknown);
        worker.once("message", (message: unknown) =>
          resume(
            Effect.succeed(
              message === "removed" || message === "changed" ? message : "unconfirmed",
            ),
          ),
        );
      });
    }),
  );

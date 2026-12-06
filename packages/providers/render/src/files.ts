import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  AdapterError,
  AdapterFilesystemError,
  type AttemptContext,
  type DirectoryResult,
  type FileEntry,
  type FileMutationInput,
  type FileMutationValue,
  type FileStat,
  type FileTransferContext,
  type FileTransferInput,
  type FileWriteInput,
  type FileWriteValue,
  type Json,
  type ReadContext,
  type Sandbox,
} from "@beachside/adapter";
import { z } from "zod";
import { mapRenderError } from "./errors";
import { quote } from "./exec";
import type { GuestRunner } from "./process";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const STREAM_READ_CHUNK_BYTES = 256 * 1024;
const STREAM_WRITE_CHUNK_BYTES = 48 * 1024;

/**
 * Guest filesystem helper (requires Python 3, present in Render's default Debian image).
 * Paths are passed strictly as argv, never interpolated into code. Atomic writes stage into a
 * private file beside the destination and publish via `os.replace` (overwrite) or `os.link`
 * (no-clobber), cleaning up the stage file on refusal.
 */
const FILESYSTEM_HELPER = String.raw`
import os,sys,json,stat,errno,ctypes,shutil,base64
op,p,q,flag,stage,data_arg=sys.argv[1:7]
published=False
created=False
touched=False
overwrite=flag=='true'
def kind(s):
 return 'symlink' if stat.S_ISLNK(s.st_mode) else 'file' if stat.S_ISREG(s.st_mode) else 'directory' if stat.S_ISDIR(s.st_mode) else 'unknown'
def rename_entry(a,b):
 if overwrite: os.replace(a,b)
 else:
  libc=ctypes.CDLL(None,use_errno=True)
  fn=getattr(libc,'renameat2',None)
  if fn is None: raise OSError(errno.ENOSYS,'renameat2 unavailable')
  if fn(-100,os.fsencode(a),-100,os.fsencode(b),1)!=0:
   e=ctypes.get_errno();raise OSError(e,os.strerror(e))
def publish(a,b):
 global published
 if overwrite and os.path.lexists(b) and not stat.S_ISREG(os.lstat(b).st_mode): raise OSError(errno.EINVAL,'regular destination required')
 if overwrite: os.replace(a,b);published=True
 else:
  os.link(a,b,follow_symlinks=False);published=True;os.unlink(a)
def parents(path):
 os.makedirs(os.path.dirname(path) or '/',exist_ok=True)
def regular(path):
 s=os.lstat(path)
 if not stat.S_ISREG(s.st_mode): raise OSError(errno.EINVAL,'regular file required')
try:
 result={}
 if op=='list':
  entries=[]; names=0
  with os.scandir(p) as it:
   for e in it:
    names+=len(e.name.encode('utf-8'))
    if len(entries)>=1024 or names>65536: raise OSError(errno.EFBIG,'directory bound exceeded')
    try: t=kind(e.stat(follow_symlinks=False))
    except FileNotFoundError: t='unknown'
    entries.append({'name':e.name,'type':t})
  entries.sort(key=lambda e:e['name'])
  result={'entries':entries,'completeness':'complete'}
 elif op=='stat':
  s=os.stat(p) if overwrite else os.lstat(p)
  result={'type':kind(s),'sizeBytes':s.st_size,'modifiedAt':s.st_mtime,'mode':stat.S_IMODE(s.st_mode)}
 elif op=='mkdir':
  a=p
  while a!='/' and not os.path.lexists(a): a=os.path.dirname(a)
  if not os.path.isdir(a): raise OSError(errno.EINVAL,'existing entry is not a directory')
  touched=True
  try:
   if overwrite: os.makedirs(p,exist_ok=True)
   else: os.mkdir(p)
  except FileExistsError:
   if not os.path.isdir(p): raise OSError(errno.EINVAL,'existing entry is not a directory')
 elif op=='remove':
  try:
   s=os.lstat(p)
   if stat.S_ISDIR(s.st_mode):
    if overwrite: shutil.rmtree(p)
    else: os.rmdir(p)
   else: os.unlink(p)
  except FileNotFoundError: pass
 elif op=='exists':
  try: os.lstat(p);result={'exists':True}
  except FileNotFoundError: result={'exists':False}
 elif op=='reserve':
  parents(p);fd=os.open(p,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600);os.close(fd)
 elif op=='pwrite':
  data=base64.b64decode(data_arg,validate=True)
  if len(data)>65536: raise OSError(errno.EFBIG,'chunk bound exceeded')
  fd=os.open(p,os.O_WRONLY|os.O_NOFOLLOW)
  try:
   if not stat.S_ISREG(os.fstat(fd).st_mode): raise OSError(errno.EINVAL,'regular file required')
   n=os.pwrite(fd,data,int(q))
  finally: os.close(fd)
  result={'bytesWritten':n}
 elif op=='readchunk':
  fd=os.open(p,os.O_RDONLY|os.O_NONBLOCK)
  with os.fdopen(fd,'rb') as f:
   st=os.fstat(f.fileno())
   if not stat.S_ISREG(st.st_mode): raise OSError(errno.EINVAL,'regular file required')
   f.seek(int(q));data=f.read(int(stage))
  result={'total':st.st_size,'data':base64.b64encode(data).decode('ascii')}
 elif op=='publish':
  regular(p)
  try: publish(p,q);published=True
  finally:
   if not published and os.path.lexists(p): os.unlink(p)
 elif op=='copy':
  regular(p)
  if overwrite and os.path.lexists(q) and not stat.S_ISREG(os.lstat(q).st_mode): raise OSError(errno.EINVAL,'regular destination required')
  parents(stage);fd=os.open(stage,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600);created=True
  try:
   src=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
   with os.fdopen(src,'rb') as inp,os.fdopen(fd,'wb') as out:
    if not stat.S_ISREG(os.fstat(inp.fileno()).st_mode): raise OSError(errno.EINVAL,'regular file required')
    shutil.copyfileobj(inp,out,65536)
   publish(stage,q);published=True
  finally:
   if created and os.path.lexists(stage): os.unlink(stage)
 elif op=='move':
  os.lstat(p);rename_entry(p,q)
 print(json.dumps({'ok':True,'value':result},ensure_ascii=True))
except OSError as e:
 code='NOT_FOUND' if e.errno==errno.ENOENT else 'CONFLICT' if e.errno in (errno.EEXIST,errno.ENOTEMPTY) else 'FORBIDDEN' if e.errno in (errno.EACCES,errno.EPERM) else 'CAPACITY' if e.errno in (errno.EFBIG,errno.ENOSPC) else 'UNSUPPORTED' if e.errno in (errno.EXDEV,errno.ENOSYS,errno.EOPNOTSUPP) else 'INVALID_ARGUMENT'
 print(json.dumps({'ok':False,'code':code,'effect':'applied' if published else 'possible' if (created and os.path.lexists(stage)) or (op=='remove' and overwrite) or (op=='mkdir' and overwrite and touched) else 'none','temporaryPaths':[stage] if created and os.path.lexists(stage) else []}))
`;

const FailureSchema = z.object({
  ok: z.literal(false),
  code: z.enum([
    "NOT_FOUND",
    "CONFLICT",
    "FORBIDDEN",
    "CAPACITY",
    "UNSUPPORTED",
    "INVALID_ARGUMENT",
  ]),
  effect: z.enum(["none", "possible", "applied"]),
  temporaryPaths: z.array(z.string()),
});

const ReceiptSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: z.json() }),
  FailureSchema,
]);

const StatValueSchema = z.object({
  type: z.enum(["file", "directory", "symlink", "unknown"]),
  sizeBytes: z.number().int().nonnegative().safe(),
  modifiedAt: z.number().finite(),
  mode: z.number().int().nonnegative().safe(),
});

const ListValueSchema = z.object({
  entries: z.array(
    z.object({
      name: z.string().min(1),
      type: z.enum(["file", "directory", "symlink", "unknown"]),
    }),
  ),
  completeness: z.literal("complete"),
});

const ExistsValueSchema = z.object({ exists: z.boolean() });

const ReadChunkSchema = z.object({
  total: z.number().int().nonnegative().safe(),
  data: z.string(),
});

export type NativeFileTransport = {
  upload(sandbox: Sandbox, path: string, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  download(
    sandbox: Sandbox,
    path: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<Uint8Array>;
  runGuest(sandbox: Sandbox): GuestRunner;
};

function stagePathFor(destination: string): string {
  const dir = posix.dirname(destination) || "/";

  return posix.join(dir, `.beachside-${randomUUID()}`);
}

function helperCommand(
  op: string,
  p: string,
  q: string,
  flag: boolean,
  stage: string,
  data: string,
): string {
  return ["python3", "-c", FILESYSTEM_HELPER, op, p, q, String(flag), stage, data]
    .map(quote)
    .join(" ");
}

async function runHelper(
  run: GuestRunner,
  op: string,
  p: string,
  q: string,
  flag: boolean,
  stage: string,
  data: string,
  ctx: ReadContext,
): Promise<z.output<typeof ReceiptSchema>> {
  const result = await run(helperCommand(op, p, q, flag, stage, data), ctx);
  let parsedJson: unknown;

  try {
    parsedJson = JSON.parse(result.stdout.trim());
  } catch {
    throw new AdapterError("UNAVAILABLE", "Render guest filesystem helper returned invalid JSON");
  }

  const receipt = ReceiptSchema.safeParse(parsedJson);

  if (!receipt.success)
    throw new AdapterError(
      "UNAVAILABLE",
      "Render guest filesystem helper returned an invalid receipt",
    );

  return receipt.data;
}

function unwrapReceipt(receipt: z.output<typeof ReceiptSchema>, operation: string): Json {
  if (receipt.ok) return receipt.value;

  throw new AdapterFilesystemError(
    receipt.code,
    `Render filesystem ${operation} failed (${receipt.code})`,
    {
      effect: receipt.effect,
      temporaryPaths: receipt.temporaryPaths,
    },
  );
}

async function cleanupStage(run: GuestRunner, stage: string): Promise<void> {
  try {
    await run(`rm -f -- ${quote(stage)}`, {
      signal: AbortSignal.timeout(10_000),
      deadline: Date.now() + 10_000,
    });
  } catch {
    // Best-effort cleanup of staging file.
  }
}

export function createRenderFiles(transport: NativeFileTransport) {
  async function stat(
    input: { sandbox: Sandbox; path: string; followSymlinks: boolean },
    ctx: ReadContext,
  ): Promise<FileStat> {
    const receipt = await runHelper(
      transport.runGuest(input.sandbox),
      "stat",
      input.path,
      "",
      input.followSymlinks,
      "",
      "",
      ctx,
    );

    const parsed = StatValueSchema.safeParse(unwrapReceipt(receipt, "stat"));

    if (!parsed.success)
      throw new AdapterError("UNAVAILABLE", "Render returned invalid file stat metadata");

    return {
      type: parsed.data.type,
      sizeBytes: parsed.data.sizeBytes,
      modifiedAt: new Date(parsed.data.modifiedAt * 1000).toISOString(),
      mode: parsed.data.mode,
    };
  }

  async function read(
    input: { sandbox: Sandbox; path: string; maxBytes?: number },
    ctx: ReadContext,
  ): Promise<Uint8Array> {
    const maxBytes = input.maxBytes ?? MAX_FILE_BYTES;

    const info = await stat(
      { sandbox: input.sandbox, path: input.path, followSymlinks: true },
      ctx,
    );

    if (info.type !== "file")
      throw new AdapterError("INVALID_ARGUMENT", "The requested path is not a regular file");

    if (info.sizeBytes !== undefined && info.sizeBytes > maxBytes)
      throw new AdapterError("CAPACITY", `File exceeds the ${maxBytes}-byte read limit`);

    try {
      const bytes = await transport.download(input.sandbox, input.path, maxBytes, ctx.signal);

      if (bytes.byteLength > maxBytes)
        throw new AdapterError("CAPACITY", `File exceeds the ${maxBytes}-byte read limit`);

      return bytes;
    } catch (error) {
      throw mapRenderError(error, "Render file download failed").error;
    }
  }

  async function write(
    input: FileWriteInput,
    ctx: AttemptContext,
  ): Promise<
    FileWriteValue | ReturnType<AttemptContext["reject"]> | ReturnType<AttemptContext["unknown"]>
  > {
    if (input.bytes.byteLength > MAX_FILE_BYTES)
      return ctx.reject("CAPACITY", `File exceeds the ${MAX_FILE_BYTES}-byte write limit`);

    const run = transport.runGuest(input.sandbox);
    const readCtx: ReadContext = { signal: ctx.signal, deadline: Date.now() + 60_000 };
    const stage = stagePathFor(input.path);

    try {
      const reserveReceipt = await runHelper(run, "reserve", stage, "", false, stage, "", readCtx);

      if (!reserveReceipt.ok)
        return ctx.reject(
          reserveReceipt.code,
          `Render could not reserve staging file (${reserveReceipt.code})`,
        );
    } catch (error) {
      const mapped = mapRenderError(error, "Render file staging failed");

      return mapped.refusedBeforeEffect
        ? ctx.reject(mapped.error.code, mapped.error.message)
        : ctx.unknown("Render file staging outcome is unknown");
    }

    try {
      await transport.upload(input.sandbox, stage, input.bytes, ctx.signal);
    } catch (error) {
      await cleanupStage(run, stage);
      const mapped = mapRenderError(error, "Render file upload failed");

      return mapped.refusedBeforeEffect
        ? ctx.reject(mapped.error.code, mapped.error.message)
        : ctx.unknown("Render file upload outcome is unknown");
    }

    try {
      const publishReceipt = await runHelper(
        run,
        "publish",
        stage,
        input.path,
        input.overwrite,
        stage,
        "",
        readCtx,
      );

      if (!publishReceipt.ok) {
        return publishReceipt.effect === "none"
          ? ctx.reject(publishReceipt.code, `Render file publish refused (${publishReceipt.code})`)
          : ctx.unknown(`Render file publish outcome is uncertain (${publishReceipt.code})`);
      }

      return { bytesWritten: input.bytes.byteLength };
    } catch (error) {
      await cleanupStage(run, stage);
      const mapped = mapRenderError(error, "Render file publish failed");

      return mapped.refusedBeforeEffect
        ? ctx.reject(mapped.error.code, mapped.error.message)
        : ctx.unknown("Render file publish was not confirmed");
    }
  }

  async function readDirectory(
    input: { sandbox: Sandbox; path: string },
    ctx: ReadContext,
  ): Promise<DirectoryResult> {
    const receipt = await runHelper(
      transport.runGuest(input.sandbox),
      "list",
      input.path,
      "",
      false,
      "",
      "",
      ctx,
    );

    const parsed = ListValueSchema.safeParse(unwrapReceipt(receipt, "list"));

    if (!parsed.success)
      throw new AdapterError("UNAVAILABLE", "Render returned invalid directory listing");

    return {
      ...parsed.data,
      observedAt: new Date().toISOString(),
    };
  }

  async function list(
    input: { sandbox: Sandbox; path: string },
    ctx: ReadContext,
  ): Promise<FileEntry[]> {
    return (await readDirectory(input, ctx)).entries;
  }

  async function exists(
    input: { sandbox: Sandbox; path: string },
    ctx: ReadContext,
  ): Promise<boolean> {
    const receipt = await runHelper(
      transport.runGuest(input.sandbox),
      "exists",
      input.path,
      "",
      false,
      "",
      "",
      ctx,
    );

    const parsed = ExistsValueSchema.safeParse(unwrapReceipt(receipt, "exists"));

    if (!parsed.success)
      throw new AdapterError("UNAVAILABLE", "Render returned invalid exists response");

    return parsed.data.exists;
  }

  async function makeDirectory(input: FileMutationInput, ctx: AttemptContext) {
    const readCtx: ReadContext = { signal: ctx.signal, deadline: Date.now() + 60_000 };

    try {
      const receipt = await runHelper(
        transport.runGuest(input.sandbox),
        "mkdir",
        input.path,
        "",
        Boolean(input.recursive),
        "",
        "",
        readCtx,
      );

      if (!receipt.ok) {
        return receipt.effect === "none"
          ? ctx.reject(receipt.code, `Render directory creation failed (${receipt.code})`)
          : ctx.unknown(`Render directory creation outcome is uncertain (${receipt.code})`);
      }

      return { acknowledged: true as const } satisfies FileMutationValue;
    } catch (error) {
      const mapped = mapRenderError(error, "Render directory creation failed");

      return mapped.refusedBeforeEffect
        ? ctx.reject(mapped.error.code, mapped.error.message)
        : ctx.unknown("Render directory creation was not confirmed");
    }
  }

  async function remove(input: FileMutationInput, ctx: AttemptContext) {
    const readCtx: ReadContext = { signal: ctx.signal, deadline: Date.now() + 60_000 };

    try {
      const receipt = await runHelper(
        transport.runGuest(input.sandbox),
        "remove",
        input.path,
        "",
        Boolean(input.recursive),
        "",
        "",
        readCtx,
      );

      if (!receipt.ok) {
        return receipt.effect === "none"
          ? ctx.reject(receipt.code, `Render file removal failed (${receipt.code})`)
          : ctx.unknown(`Render file removal outcome is uncertain (${receipt.code})`);
      }

      return { acknowledged: true as const } satisfies FileMutationValue;
    } catch (error) {
      const mapped = mapRenderError(error, "Render file removal failed");

      return mapped.refusedBeforeEffect
        ? ctx.reject(mapped.error.code, mapped.error.message)
        : ctx.unknown("Render file removal was not confirmed");
    }
  }

  async function readStream(
    input: { sandbox: Sandbox; path: string },
    ctx: ReadContext,
  ): Promise<ReadableStream<Uint8Array>> {
    const run = transport.runGuest(input.sandbox);

    const info = await stat(
      { sandbox: input.sandbox, path: input.path, followSymlinks: true },
      ctx,
    );

    if (info.type !== "file")
      throw new AdapterError("INVALID_ARGUMENT", "The requested path is not a regular file");

    let offset = 0;

    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (ctx.signal.aborted) {
          controller.error(new AdapterError("TIMEOUT", "Render file stream aborted"));

          return;
        }

        try {
          const receipt = await runHelper(
            run,
            "readchunk",
            input.path,
            String(offset),
            false,
            String(STREAM_READ_CHUNK_BYTES),
            "",
            ctx,
          );

          const parsed = ReadChunkSchema.safeParse(unwrapReceipt(receipt, "read"));

          if (!parsed.success) {
            controller.error(new AdapterError("UNAVAILABLE", "Render returned invalid chunk"));

            return;
          }

          const chunk = new Uint8Array(Buffer.from(parsed.data.data, "base64"));

          if (chunk.byteLength > 0) {
            offset += chunk.byteLength;
            controller.enqueue(chunk);
          }

          if (chunk.byteLength === 0 || offset >= parsed.data.total) {
            controller.close();
          }
        } catch (error) {
          controller.error(error);
        }
      },
    });
  }

  async function writeStream(
    input: {
      sandbox: Sandbox;
      path: string;
      bytes: AsyncIterable<Uint8Array>;
      overwrite: boolean;
    },
    ctx: FileTransferContext,
  ): Promise<{ bytesWritten: number }> {
    const run = transport.runGuest(input.sandbox);
    const readCtx: ReadContext = { signal: ctx.signal, deadline: ctx.deadline };
    const stage = stagePathFor(input.path);

    const reserveReceipt = await runHelper(run, "reserve", stage, "", false, stage, "", readCtx);
    unwrapReceipt(reserveReceipt, "reserve");

    let offset = 0;

    try {
      for await (const raw of input.bytes) {
        if (ctx.signal.aborted)
          throw new AdapterError("TIMEOUT", "Render file write stream aborted");

        for (let i = 0; i < raw.byteLength; i += STREAM_WRITE_CHUNK_BYTES) {
          const slice = raw.subarray(i, i + STREAM_WRITE_CHUNK_BYTES);

          const pwriteReceipt = await runHelper(
            run,
            "pwrite",
            stage,
            String(offset),
            false,
            stage,
            Buffer.from(slice).toString("base64"),
            readCtx,
          );

          unwrapReceipt(pwriteReceipt, "pwrite");
          offset += slice.byteLength;
        }
      }

      const publishReceipt = await runHelper(
        run,
        "publish",
        stage,
        input.path,
        input.overwrite,
        stage,
        "",
        readCtx,
      );

      unwrapReceipt(publishReceipt, "publish");

      return { bytesWritten: offset };
    } catch (error) {
      await cleanupStage(run, stage);
      throw error;
    }
  }

  async function copy(
    input: FileTransferInput,
    ctx: FileTransferContext,
  ): Promise<{ acknowledged: true }> {
    const stage = stagePathFor(input.destination);

    const receipt = await runHelper(
      transport.runGuest(input.sandbox),
      "copy",
      input.source,
      input.destination,
      input.overwrite,
      stage,
      "",
      { signal: ctx.signal, deadline: ctx.deadline },
    );

    unwrapReceipt(receipt, "copy");

    return { acknowledged: true };
  }

  async function move(
    input: FileTransferInput,
    ctx: FileTransferContext,
  ): Promise<{ acknowledged: true }> {
    const receipt = await runHelper(
      transport.runGuest(input.sandbox),
      "move",
      input.source,
      input.destination,
      input.overwrite,
      "",
      "",
      { signal: ctx.signal, deadline: ctx.deadline },
    );

    unwrapReceipt(receipt, "move");

    return { acknowledged: true };
  }

  return {
    maxBytes: MAX_FILE_BYTES,
    read,
    write,
    readDirectory,
    stat,
    readStream,
    writeStream,
    copy,
    move,
    list,
    exists,
    makeDirectory,
    remove,
  };
}

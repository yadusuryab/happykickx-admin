"use client";

import { useMemo, useRef, useState } from "react";
import { ImagePlus, Images, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { client } from "@/lib/sanity";
import { compressImage } from "@/lib/compress";
import {
  Btn,
  Modal,
  ModalBody,
  ModalFoot,
  ModalHead,
  Thumb,
  inputCls,
} from "@/components/admin/ui";
import { slugify, type Brand } from "../../../lib/brand-shared";

type Media = { file: File; url: string };
type Draft = { id: string; title: string; media: Media | null };

const uid = () => Math.random().toString(36).slice(2, 9);
const blank = (): Draft => ({ id: uid(), title: "", media: null });

// "nike-logo_2.png" -> "Nike Logo 2"
const nameFromFile = (f: File) =>
  f.name
    .replace(/\.[^.]+$/, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (m) => m.toUpperCase());

export default function BrandBulkAdd({
  brands,
  onSaved,
  onClose,
}: {
  brands: Brand[];
  onSaved: (next: Brand[]) => void;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<Draft[]>(() => [blank(), blank(), blank()]);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const multiRef = useRef<HTMLInputElement>(null);
  const pickFor = useRef<string | null>(null);

  // Per-row warnings. Slugs are generated from the name, never shown to the user.
  const issues = useMemo(() => {
    const taken = new Set(brands.map((b) => b.slug));
    const seen = new Set<string>();
    const out: Record<string, string> = {};
    for (const r of rows) {
      const s = slugify(r.title);
      if (!r.title.trim()) continue;
      if (!s) out[r.id] = "Use letters or numbers in the name";
      else if (taken.has(s)) out[r.id] = "A brand with this name already exists";
      else if (seen.has(s)) out[r.id] = "Repeated in this list";
      seen.add(s);
    }
    return out;
  }, [rows, brands]);

  const filled = rows.filter((r) => r.title.trim());
  const hasIssues = Object.keys(issues).length > 0;

  const update = (id: string, patch: Partial<Draft>) =>
    setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const addRowAfter = (id: string) => {
    const fresh = blank();
    setRows((rs) => {
      const i = rs.findIndex((r) => r.id === id);
      const next = [...rs];
      next.splice(i + 1, 0, fresh);
      return next;
    });
    setFocusId(fresh.id);
  };

  const removeRow = (id: string) =>
    setRows((rs) => (rs.length > 1 ? rs.filter((r) => r.id !== id) : [blank()]));

  // Pasting a multi-line list fills one row per line.
  const onPaste = (id: string, e: React.ClipboardEvent<HTMLInputElement>) => {
    const lines = e.clipboardData
      .getData("text")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) return;
    e.preventDefault();
    setRows((rs) => {
      const i = rs.findIndex((r) => r.id === id);
      const current = rs[i];
      const extra = lines.slice(current.title.trim() ? 0 : 1).map((title) => ({
        ...blank(),
        title,
      }));
      const head = current.title.trim() ? current : { ...current, title: lines[0] };
      const next = [...rs];
      next.splice(i, 1, head, ...extra);
      return next;
    });
  };

  // Many logos at once: each image becomes a row, named after its file.
  const addFiles = async (list: FileList | File[]) => {
    const files = Array.from(list).filter((f) => f.type.startsWith("image/"));
    if (!files.length) return toast.error("Select image files");
    setUploading("bulk");
    const results = await Promise.allSettled(files.map((f) => compressImage(f)));
    const drafts: Draft[] = [];
    let failed = 0;
    results.forEach((r, i) => {
      if (r.status === "fulfilled")
        drafts.push({
          id: uid(),
          title: nameFromFile(files[i]),
          media: { file: r.value, url: URL.createObjectURL(r.value) },
        });
      else failed++;
    });
    setRows((rs) => [...rs.filter((r) => r.title.trim() || r.media), ...drafts, blank()]);
    setUploading(null);
    if (failed) toast.error(`${failed} image${failed > 1 ? "s" : ""} couldn't be processed`);
  };

  const pickImage = async (file?: File) => {
    const id = pickFor.current;
    if (!file || !id) return;
    if (!file.type.startsWith("image/")) return toast.error("Select an image");
    setUploading(id);
    try {
      const c = await compressImage(file);
      update(id, { media: { file: c, url: URL.createObjectURL(c) } });
    } catch {
      toast.error("Couldn't process image");
    } finally {
      setUploading(null);
    }
  };

  const save = async () => {
    if (!filled.length || hasIssues) return;
    setBusy(true);
    try {
      const startAt = brands.reduce((m, b) => Math.max(m, b.orderNumber), 0);

      // Upload all logos in parallel.
      const assets = await Promise.all(
        filled.map((r) =>
          r.media
            ? client.assets.upload("image", r.media.file, { filename: r.media.file.name })
            : null,
        ),
      );

      const tx = client.transaction();
      const created: Brand[] = filled.map((r, i) => {
        const title = r.title.trim();
        const slug = slugify(title);
        const asset = assets[i];
        const _id = `brand-${slug}-${Date.now().toString(36)}${i}`;
        const orderNumber = startAt + i + 1;
        tx.create({
          _id,
          _type: "brand",
          title,
          slug: { _type: "slug", current: slug },
          orderNumber,
          ...(asset
            ? { logo: { _type: "image", asset: { _type: "reference", _ref: asset._id } } }
            : {}),
        });
        return { _id, title, slug, img: asset?.url, orderNumber };
      });
      await tx.commit();

      toast.success(created.length === 1 ? "Brand added" : `${created.length} brands added`);
      onSaved([...brands, ...created]);
      onClose();
    } catch (e) {
      toast.error((e as Error).message || "Couldn't save");
      setBusy(false);
    }
  };

  return (
    <Modal onClose={onClose}>
      <ModalHead title={<>Add<br />brands.</>} onClose={onClose} />
      <ModalBody>
        <div
          role="button"
          tabIndex={0}
          onClick={() => multiRef.current?.click()}
          onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && multiRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            addFiles(e.dataTransfer.files);
          }}
          className={`flex cursor-pointer flex-col items-center gap-1 rounded-2xl border-2 border-dashed px-4 py-6 text-center transition-colors ${
            dragging
              ? "border-neutral-900 bg-neutral-100"
              : "border-neutral-300 hover:border-neutral-400"
          }`}
        >
          <Images className={`h-6 w-6 ${uploading === "bulk" ? "animate-pulse" : ""}`} />
          <p className="text-sm font-bold">
            {uploading === "bulk" ? "Processing images…" : "Select or drop logos"}
          </p>
          <p className="text-xs font-medium text-neutral-400">
            Each image becomes a brand, named from its file. You can rename them below.
          </p>
        </div>

        <div className="space-y-3">
          {rows.map((r, i) => {
            const issue = issues[r.id];
            return (
              <div key={r.id}>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    title={r.media ? "Replace logo" : "Add logo"}
                    onClick={() => {
                      pickFor.current = r.id;
                      fileRef.current?.click();
                    }}
                    className="group relative shrink-0 overflow-hidden rounded-xl"
                  >
                    <Thumb src={r.media?.url} className="h-12 w-12" />
                    {!r.media && (
                      <span className="absolute inset-0 flex items-center justify-center text-neutral-400 group-hover:text-neutral-700">
                        <ImagePlus className="h-4 w-4" />
                      </span>
                    )}
                    {uploading === r.id && (
                      <span className="absolute inset-0 animate-pulse bg-white/70" />
                    )}
                  </button>

                  <input
                    className={`${inputCls} ${issue ? "!border-amber-400" : ""}`}
                    placeholder={`Brand ${i + 1}`}
                    value={r.title}
                    autoFocus={r.id === focusId || (i === 0 && !focusId)}
                    onChange={(e) => update(r.id, { title: e.target.value })}
                    onPaste={(e) => onPaste(r.id, e)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        if (r.title.trim()) addRowAfter(r.id);
                      } else if (e.key === "Backspace" && !r.title && rows.length > 1) {
                        e.preventDefault();
                        const prev = rows[i - 1] ?? rows[i + 1];
                        removeRow(r.id);
                        setFocusId(prev?.id ?? null);
                      }
                    }}
                  />

                  <Btn icon title="Remove" onClick={() => removeRow(r.id)}>
                    <X className="h-4 w-4" />
                  </Btn>
                </div>
                {issue && (
                  <p className="mt-1.5 pl-[3.75rem] text-xs font-semibold text-amber-600">
                    {issue}
                  </p>
                )}
              </div>
            );
          })}
        </div>

        <Btn onClick={() => addRowAfter(rows[rows.length - 1].id)}>
          <Plus className="h-4 w-4" />
          Add another
        </Btn>

        <input
          ref={multiRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files?.length) addFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            pickImage(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
      </ModalBody>
      <ModalFoot>
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn
          variant="primary"
          onClick={save}
          loading={busy}
          disabled={busy || !filled.length || hasIssues}
        >
          {filled.length > 1 ? `Add ${filled.length} brands` : "Add brand"}
        </Btn>
      </ModalFoot>
    </Modal>
  );
}
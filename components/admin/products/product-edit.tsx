"use client";

import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Image as ImageIcon,
  Plus,
  Trash2,
  Video as VideoIcon,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { client } from "@/lib/sanity";
import { useQuery } from "@/lib/admin-data";
import { compressImage, compressVideo } from "@/lib/compress";
import {
  Btn,
  Chip,
  Modal,
  ModalBody,
  ModalFoot,
  ModalHead,
  inputCls,
  labelCls,
} from "@/components/admin/ui";
import {
  DEFAULT_SIZES,
  DISABLE_REASONS,
  LABELS,
  QUALITIES,
  type Shoe,
} from "./shared";
import { QUERY as CATEGORY_QUERY, type Category } from "@/lib/cat-shared";
import { QUERY as BRAND_QUERY, type Brand } from "@/lib/brand-shared";

const MB = 1024 * 1024;
const MAX_VIDEO_MB = 300;
const TARGET_MB = 4; // Vercel body limit is ~4.5MB
const DEFAULT_EXTRA_SHIPPING = 100;
const MAX_IMAGES = 10;

type Media = { file: File; url: string };

// One tile in the gallery. Existing images have `ref`; new ones have `file`.
type ImgItem = {
  key: string;
  url: string; // CDN url (existing) or blob preview url (new)
  ref?: string; // Sanity asset id (existing only)
  file?: File; // compressed file waiting to upload (new only)
};

const uid = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36);

const cdn = (url: string, size: number) =>
  `${url}?w=${size}&h=${size}&fit=crop&auto=format`;

async function send(url: string, method: string, body?: FormData) {
  const res = await fetch(url, { method, body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const toList = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

export default function ProductEdit({
  shoe,
  shoes,
  onSaved,
  onClose,
}: {
  shoe: Shoe;
  shoes: Shoe[];
  onSaved: (next: Shoe[]) => void;
  onClose: () => void;
}) {
  const total = shoes.length;
  const { data: categories } = useQuery<Category[]>(
    "categories",
    CATEGORY_QUERY,
  );
  const { data: brands } = useQuery<Brand[]>("brands", BRAND_QUERY);

  const [f, setF] = useState({
    productName: shoe.productName,
    price: shoe.price,
    orderNumber: shoe.orderNumber,
    productLabel: shoe.productLabel ?? [],
    disabledSizes: shoe.disabledSizes ?? [],
    quality: shoe.quality ?? ["10a"],
    description: shoe.description ?? "",
    madeIn: shoe.madeIn ?? "",
    offer2Pair: shoe.offer2Pair ?? false,
    stock: shoe.stock ?? 0,
    isDisabled: shoe.isDisabled ?? false,
    disableReason: shoe.disableReason ?? "",
    // Loaded from the document below (not part of the list query)
    extraShipping: false,
    extraShippingAmount: DEFAULT_EXTRA_SHIPPING as number | "",
  });

  // Brand, category, shipping and images are read from the document once.
  const [refs, setRefs] = useState<{ category: string; brand: string } | null>(
    null,
  );
  const [imgs, setImgs] = useState<ImgItem[] | null>(null); // null = not loaded / failed
  const [imgsDirty, setImgsDirty] = useState(false); // only write `images` if touched

  useEffect(() => {
    client
      .fetch(
        `*[_id == $id][0]{
          "category": category._ref,
          "brand": brand._ref,
          extraShipping,
          extraShippingAmount,
          "images": images[defined(asset)]{ _key, "ref": asset._ref, "url": asset->url }
        }`,
        { id: shoe._id },
      )
      .then((r) => {
        setRefs({ category: r?.category ?? "", brand: r?.brand ?? "" });
        setImgs(
          (r?.images ?? []).map(
            (i: { _key: string; ref: string; url: string }) => ({
              key: i._key,
              ref: i.ref,
              url: i.url,
            }),
          ),
        );
        setF((p) => ({
          ...p,
          extraShipping: !!r?.extraShipping,
          extraShippingAmount: r?.extraShippingAmount ?? DEFAULT_EXTRA_SHIPPING,
        }));
      })
      .catch(() => setRefs({ category: "", brand: "" }));
  }, [shoe._id]);

  const [tags, setTags] = useState((shoe.tags ?? []).join(", "));
  const [colors, setColors] = useState((shoe.colorVariants ?? []).join(", "));
  const [vid, setVid] = useState<Media | null>(null);
  const [poster, setPoster] = useState<Media | null>(null);
  const [busy, setBusy] = useState<"image" | "video" | "save" | null>(null);
  const [progress, setProgress] = useState(0);
  const [err, setErr] = useState("");
  const imgRef = useRef<HTMLInputElement>(null);
  const vidRef = useRef<HTMLInputElement>(null);
  const posterRef = useRef<HTMLInputElement>(null);

  // Drag & drop state
  const dragFrom = useRef<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);

  // Revoke blob previews on unmount
  const imgsRef = useRef<ImgItem[] | null>(null);
  imgsRef.current = imgs;
  useEffect(
    () => () => {
      imgsRef.current?.forEach((i) => i.file && URL.revokeObjectURL(i.url));
    },
    [],
  );

  const flip = (
    k: "productLabel" | "disabledSizes" | "quality",
    v: string | number,
  ) =>
    setF((p) => {
      const a = p[k] as (string | number)[];
      return {
        ...p,
        [k]: a.includes(v) ? a.filter((x) => x !== v) : [...a, v],
      };
    });

  // Used for the video poster only
  const pickImage = async (
    file: File | undefined,
    set: (m: Media) => void,
    max?: number,
    quality?: number,
  ) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) return toast.error("Select an image");
    setBusy("image");
    try {
      const c = await compressImage(file, max, quality);
      set({ file: c, url: URL.createObjectURL(c) });
    } catch {
      toast.error("Couldn't process image");
    } finally {
      setBusy(null);
    }
  };

  // ---- Gallery ----
  const pickImages = async (files: FileList | null) => {
    if (!files?.length || !imgs) return;
    const room = MAX_IMAGES - imgs.length;
    if (room <= 0) return toast.error(`Maximum ${MAX_IMAGES} images`);

    const all = Array.from(files);
    const valid = all.filter((x) => x.type.startsWith("image/"));
    if (valid.length < all.length)
      toast.error("Some files were skipped (not images)");
    if (valid.length > room)
      toast.error(`Only ${room} more image${room > 1 ? "s" : ""} allowed`);

    setBusy("image");
    const added: ImgItem[] = [];
    for (const file of valid.slice(0, room)) {
      try {
        const c = await compressImage(file);
        if (c.size > TARGET_MB * MB) {
          toast.error(`${file.name} is still too large after compression`);
          continue;
        }
        added.push({ key: uid(), file: c, url: URL.createObjectURL(c) });
      } catch {
        toast.error(`Couldn't process ${file.name}`);
      }
    }
    if (added.length) {
      setImgs((p) => (p ? [...p, ...added] : p));
      setImgsDirty(true);
    }
    setBusy(null);
  };

  const moveImg = (from: number, to: number) => {
    if (!imgs || from === to || to < 0 || to >= imgs.length) return;
    setImgs((p) => {
      if (!p) return p;
      const a = [...p];
      const [x] = a.splice(from, 1);
      a.splice(to, 0, x);
      return a;
    });
    setImgsDirty(true);
  };

  const removeImg = (i: number) => {
    setImgs((p) => {
      if (!p) return p;
      const target = p[i];
      if (target?.file) URL.revokeObjectURL(target.url);
      return p.filter((_, idx) => idx !== i);
    });
    setImgsDirty(true);
  };

  const pickVideo = async (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("video/")) return setErr("Select a video file");
    if (file.size > MAX_VIDEO_MB * MB)
      return setErr(`Video must be under ${MAX_VIDEO_MB}MB`);
    setErr("");
    setBusy("video");
    setProgress(0);
    try {
      const c = await compressVideo(file, TARGET_MB, setProgress);
      if (c.size > TARGET_MB * MB)
        return setErr(`Couldn't get under ${TARGET_MB}MB. Try a shorter clip.`);
      setVid({ file: c, url: URL.createObjectURL(c) });
    } catch {
      setErr("Compression failed. Try another file.");
    } finally {
      setBusy(null);
    }
  };

  const removeVideo = async () => {
    if (!confirm("Remove this video?")) return;
    try {
      await send(`/api/products/${shoe._id}/video`, "DELETE");
      onSaved(
        shoes.map((s) =>
          s._id === shoe._id
            ? { ...s, videoUrl: undefined, posterUrl: undefined }
            : s,
        ),
      );
      setVid(null);
      setPoster(null);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const save = async () => {
    if (!refs) return;
    if (f.extraShipping && f.extraShippingAmount === "")
      return toast.error("Enter the extra shipping charge");
    setBusy("save");
    try {
      const order = Math.max(1, Math.min(f.orderNumber, total));

      // Uploads run in parallel: new gallery images (one request each) + video/poster.
      const uploadNew = async () => {
        const out: Record<string, { id: string; url: string }> = {};
        if (!imgsDirty || !imgs) return out;
        await Promise.all(
          imgs
            .filter((i) => i.file)
            .map(async (i) => {
              const fd = new FormData();
              fd.append("image", i.file!);
              const r = await send(
                `/api/products/${shoe._id}/images`,
                "POST",
                fd,
              );
              out[i.key] = { id: r.assetId, url: r.url };
            }),
        );
        return out;
      };

      const jobs: Promise<unknown>[] = [];
      if (vid || poster) {
        const fd = new FormData();
        if (vid) fd.append("video", vid.file);
        if (poster) fd.append("poster", poster.file);
        jobs.push(send(`/api/products/${shoe._id}/video`, "PUT", fd));
      }
      const [uploaded] = await Promise.all([uploadNew(), ...jobs]);

      // Final ordered images array (only when the gallery was touched)
      let imagesField: unknown[] | null = null;
      let coverThumb: string | null | undefined; // undefined = unchanged
      if (imgsDirty && imgs) {
        imagesField = imgs.map((i) => ({
          _type: "image",
          _key: i.key,
          asset: { _type: "reference", _ref: i.ref ?? uploaded[i.key].id },
        }));
        const first = imgs[0];
        coverThumb = first
          ? cdn(first.ref ? first.url : uploaded[first.key].url, 160)
          : null;
      }

      const { disableReason, extraShippingAmount, ...rest } = f;
      const fields = {
        ...rest,
        extraShippingAmount:
          extraShippingAmount === ""
            ? DEFAULT_EXTRA_SHIPPING
            : extraShippingAmount,
        orderNumber: order,
        tags: toList(tags),
        colorVariants: toList(colors),
        ...(imagesField ? { images: imagesField } : {}),
        ...(f.isDisabled && disableReason ? { disableReason } : {}),
        ...(refs.category
          ? { category: { _type: "reference", _ref: refs.category } }
          : {}),
        ...(refs.brand
          ? { brand: { _type: "reference", _ref: refs.brand } }
          : {}),
      };
      const unset = [
        ...(f.isDisabled && disableReason ? [] : ["disableReason"]),
        ...(refs.category ? [] : ["category"]),
        ...(refs.brand ? [] : ["brand"]),
      ];

      // Re-number locally. No extra fetch. One transaction writes everything.
      const list = shoes.filter((s) => s._id !== shoe._id);
      list.splice(order - 1, 0, {
        ...shoe,
        ...rest,
        orderNumber: order,
        tags: toList(tags),
        colorVariants: toList(colors),
        ...(coverThumb !== undefined ? { img: coverThumb } : {}),
      });
      const next = list.map((s, i) => ({ ...s, orderNumber: i + 1 }));

      const tx = client.transaction();
      tx.patch(shoe._id, (p) => p.set(fields).unset(unset));
      for (const s of next) {
        const old = shoes.find((o) => o._id === s._id);
        if (s._id !== shoe._id && old && old.orderNumber !== s.orderNumber)
          tx.patch(s._id, (p) => p.set({ orderNumber: s.orderNumber }));
      }
      await tx.commit();

      onSaved(next);
      onClose();
    } catch (e) {
      toast.error((e as Error).message || "Couldn't save");
      setBusy(null);
    }
  };

  const vsrc = vid?.url ?? shoe.videoUrl;
  const gallery = imgs ?? [];

  return (
    <Modal onClose={onClose}>
      <ModalHead
        title={
          <>
            Edit
            <br />
            product.
          </>
        }
        onClose={onClose}
      />
      <ModalBody>
        {/* Images */}
        <div>
          <label className={labelCls}>
            Images{" "}
            <span className="font-medium text-neutral-400">
              (first is the cover · drag or use arrows to reorder)
            </span>
          </label>

          {!refs ? (
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="aspect-square animate-pulse rounded-2xl bg-neutral-100"
                />
              ))}
            </div>
          ) : !imgs ? (
            <p className="text-xs font-semibold text-red-500">
              Couldn&apos;t load images. Close and reopen to edit them.
            </p>
          ) : (
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
              {gallery.map((it, i) => (
                <div
                  key={it.key}
                  draggable
                  onDragStart={(e) => {
                    dragFrom.current = i;
                    e.dataTransfer.effectAllowed = "move";
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (overIdx !== i) setOverIdx(i);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (dragFrom.current !== null) moveImg(dragFrom.current, i);
                    dragFrom.current = null;
                    setOverIdx(null);
                  }}
                  onDragEnd={() => {
                    dragFrom.current = null;
                    setOverIdx(null);
                  }}
                  className={`group relative aspect-square cursor-grab overflow-hidden rounded-2xl border bg-neutral-100 active:cursor-grabbing ${
                    overIdx === i && dragFrom.current !== i
                      ? "border-blue-600 ring-2 ring-blue-600"
                      : "border-neutral-200"
                  }`}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={it.file ? it.url : cdn(it.url, 240)}
                    alt=""
                    draggable={false}
                    className="h-full w-full object-cover"
                  />

                  {i === 0 && (
                    <span className="absolute left-1.5 top-1.5 rounded-full bg-black/70 px-2 py-0.5 text-[10px] font-bold text-white">
                      Cover
                    </span>
                  )}
                  {it.file && (
                    <span className="absolute bottom-1.5 left-1.5 rounded-full bg-blue-600 px-2 py-0.5 text-[10px] font-bold text-white">
                      New
                    </span>
                  )}

                  <button
                    type="button"
                    aria-label="Remove image"
                    onClick={() => removeImg(i)}
                    className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-black/70 text-white hover:bg-red-600"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>

                  <div className="absolute bottom-1.5 right-1.5 flex gap-1">
                    <button
                      type="button"
                      aria-label="Move left"
                      disabled={i === 0}
                      onClick={() => moveImg(i, i - 1)}
                      className="flex h-6 w-6 items-center justify-center rounded-full bg-white/90 text-neutral-900 shadow disabled:opacity-30"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label="Move right"
                      disabled={i === gallery.length - 1}
                      onClick={() => moveImg(i, i + 1)}
                      className="flex h-6 w-6 items-center justify-center rounded-full bg-white/90 text-neutral-900 shadow disabled:opacity-30"
                    >
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}

              {gallery.length < MAX_IMAGES && (
                <button
                  type="button"
                  disabled={busy === "image"}
                  onClick={() => imgRef.current?.click()}
                  className="flex aspect-square flex-col items-center justify-center gap-1 rounded-2xl border-2 border-dashed border-neutral-300 text-neutral-500 transition-colors hover:border-neutral-400 hover:bg-neutral-50 disabled:opacity-50"
                >
                  <Plus className="h-5 w-5" />
                  <span className="text-xs font-semibold">
                    {busy === "image" ? "Processing…" : "Add"}
                  </span>
                </button>
              )}
            </div>
          )}

          <input
            ref={imgRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              pickImages(e.target.files);
              e.target.value = "";
            }}
          />
          {imgsDirty && (
            <p className="mt-2 text-xs font-semibold text-blue-700">
              {gallery.length}/{MAX_IMAGES} images. Saved with “Save changes”.
            </p>
          )}
        </div>

        {/* Name + price */}
        <div className="grid grid-cols-1 gap-4">
          <div>
            <label className={labelCls}>Name</label>
            <input
              className={inputCls}
              value={f.productName}
              onChange={(e) => setF({ ...f, productName: e.target.value })}
            />
          </div>
          <div>
            <label className={labelCls}>Price (₹)</label>
            <input
              type="number"
              step="0.01"
              className={inputCls}
              value={f.price}
              onChange={(e) =>
                setF({ ...f, price: parseFloat(e.target.value) || 0 })
              }
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className={labelCls}>Category</label>
            <select
              className={inputCls}
              value={refs?.category ?? ""}
              disabled={!refs}
              onChange={(e) =>
                refs && setRefs({ ...refs, category: e.target.value })
              }
            >
              <option value="">None</option>
              {categories?.map((c) => (
                <option key={c._id} value={c._id}>
                  {c.title}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls}>Brand</label>
            <select
              className={inputCls}
              value={refs?.brand ?? ""}
              disabled={!refs}
              onChange={(e) =>
                refs && setRefs({ ...refs, brand: e.target.value })
              }
            >
              <option value="">None</option>
              {brands?.map((b) => (
                <option key={b._id} value={b._id}>
                  {b.title}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <label className={labelCls}>Label</label>
          <div className="flex flex-wrap gap-2">
            {LABELS.map(([v, t]: any) => (
              <Chip
                key={v}
                active={f.productLabel.includes(v)}
                onClick={() => flip("productLabel", v)}
              >
                {t}
              </Chip>
            ))}
          </div>
        </div>

        <div>
          <label className={labelCls}>
            Sizes{" "}
            <span className="font-medium text-neutral-400">
              (tap to disable)
            </span>
          </label>
          <div className="flex flex-wrap gap-2">
            {(shoe.sizes?.length ? shoe.sizes : DEFAULT_SIZES).map((s) => (
              <Chip
                key={s}
                danger
                active={f.disabledSizes.includes(s)}
                onClick={() => flip("disabledSizes", s)}
              >
                {s}
              </Chip>
            ))}
          </div>
        </div>

        <div>
          <label className={labelCls}>Offer</label>
          <div className="flex flex-wrap gap-2">
            <Chip
              active={f.offer2Pair}
              onClick={() => setF((p) => ({ ...p, offer2Pair: !p.offer2Pair }))}
            >
              2 pair offer
            </Chip>
          </div>
        </div>

        <div>
          <label className={labelCls}>Shipping</label>
          <div className="flex flex-wrap gap-2">
            <Chip
              active={f.extraShipping}
              onClick={() =>
                setF((p) => ({ ...p, extraShipping: !p.extraShipping }))
              }
            >
              Extra shipping
            </Chip>
          </div>
          {f.extraShipping && (
            <div className="mt-3">
              <label className={labelCls}>Extra shipping charge (₹)</label>
              <input
                type="number"
                min={0}
                step={1}
                className={inputCls}
                value={f.extraShippingAmount}
                onChange={(e) =>
                  setF({
                    ...f,
                    extraShippingAmount:
                      e.target.value === ""
                        ? ""
                        : Math.max(0, Math.floor(Number(e.target.value))),
                  })
                }
              />
              <p className="mt-2 text-xs font-medium text-neutral-400">
                Charged once per order. In 2 pair orders, only the higher charge
                applies.
              </p>
            </div>
          )}
        </div>

        <div>
          <label className={labelCls}>Visibility</label>
          <Chip
            danger
            active={f.isDisabled}
            onClick={() => setF((p) => ({ ...p, isDisabled: !p.isDisabled }))}
          >
            Hide from website
          </Chip>
          {f.isDisabled && (
            <div className="mt-3 flex flex-wrap gap-2">
              {DISABLE_REASONS.map(([v, t]) => (
                <Chip
                  key={v}
                  active={f.disableReason === v}
                  onClick={() => setF({ ...f, disableReason: v })}
                >
                  {t}
                </Chip>
              ))}
            </div>
          )}
        </div>

        {/* Rarely changed. Collapsed by default. */}
        <details className="group rounded-3xl border border-neutral-200 p-4 open:space-y-4">
          <summary className="flex cursor-pointer list-none items-center justify-between text-sm font-bold">
            More details
            <ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180" />
          </summary>

          <div>
            <label className={labelCls}>Order number</label>
            <input
              type="number"
              min={1}
              max={total}
              className={inputCls}
              value={f.orderNumber}
              onChange={(e) =>
                setF({ ...f, orderNumber: Number(e.target.value) || 1 })
              }
            />
            {f.orderNumber !== shoe.orderNumber && (
              <p className="mt-2 text-xs font-semibold text-amber-600">
                Others will shift. Max {total}.
              </p>
            )}
          </div>

          <div>
            <label className={labelCls}>Description</label>
            <textarea
              rows={3}
              className={inputCls}
              value={f.description}
              onChange={(e) => setF({ ...f, description: e.target.value })}
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelCls}>Country of origin</label>
              <input
                className={inputCls}
                value={f.madeIn}
                onChange={(e) => setF({ ...f, madeIn: e.target.value })}
              />
            </div>
            <div>
              <label className={labelCls}>Stock</label>
              <input
                type="number"
                min={0}
                className={inputCls}
                value={f.stock}
                onChange={(e) =>
                  setF({ ...f, stock: Number(e.target.value) || 0 })
                }
              />
            </div>
          </div>

          <div>
            <label className={labelCls}>Quality</label>
            <div className="flex flex-wrap gap-2">
              {QUALITIES.map(([v, t]) => (
                <Chip
                  key={v}
                  active={f.quality.includes(v)}
                  onClick={() => flip("quality", v)}
                >
                  {t}
                </Chip>
              ))}
            </div>
          </div>

          <div>
            <label className={labelCls}>
              Tags{" "}
              <span className="font-medium text-neutral-400">
                (comma separated)
              </span>
            </label>
            <input
              className={inputCls}
              value={tags}
              onChange={(e) => setTags(e.target.value)}
            />
          </div>

          <div>
            <label className={labelCls}>
              Colors{" "}
              <span className="font-medium text-neutral-400">
                (comma separated)
              </span>
            </label>
            <input
              className={inputCls}
              value={colors}
              onChange={(e) => setColors(e.target.value)}
            />
          </div>

          {/* Video */}
          <div>
            <label className={labelCls}>Video</label>
            {busy === "video" ? (
              <div className="mb-3 rounded-3xl bg-neutral-100 p-5 text-center">
                <p className="text-sm font-semibold">
                  Compressing… {progress}%
                </p>
                <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-neutral-200">
                  <div
                    className="h-full rounded-full bg-blue-600 transition-all duration-300"
                    style={{ width: `${progress}%` }}
                  />
                </div>
                <p className="mt-2 text-xs font-medium text-neutral-400">
                  Runs in your browser. Keep this tab open.
                </p>
              </div>
            ) : (
              vsrc && (
                <video
                  key={vsrc}
                  src={vsrc}
                  poster={poster?.url ?? shoe.posterUrl}
                  controls
                  muted
                  playsInline
                  preload="metadata"
                  className="mb-3 aspect-video w-full rounded-3xl bg-neutral-100 object-cover"
                />
              )
            )}
            {err && (
              <p className="mb-2 text-xs font-semibold text-red-500">{err}</p>
            )}

            <div className="flex flex-wrap gap-2">
              <Btn
                className="flex-1"
                disabled={busy === "video"}
                onClick={() => vidRef.current?.click()}
              >
                <VideoIcon className="h-4 w-4" />
                {vid
                  ? "Change video"
                  : shoe.videoUrl
                    ? "Replace video"
                    : "Upload video"}
              </Btn>
              {vsrc && busy !== "video" && (
                <Btn
                  className="flex-1"
                  onClick={() => posterRef.current?.click()}
                >
                  <ImageIcon className="h-4 w-4" />
                  {poster ? "Change poster" : "Poster"}
                </Btn>
              )}
              {shoe.videoUrl && (
                <Btn
                  icon
                  variant="danger"
                  title="Remove video"
                  onClick={removeVideo}
                >
                  <Trash2 className="h-4 w-4" />
                </Btn>
              )}
            </div>
            {(vid || poster) && (
              <p className="mt-2 text-center text-xs font-semibold text-blue-700">
                {vid ? `${(vid.file.size / MB).toFixed(1)}MB ready. ` : ""}Saved
                with “Save changes”.
              </p>
            )}
            <input
              ref={vidRef}
              type="file"
              accept="video/*"
              hidden
              onChange={(e) => {
                pickVideo(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            <input
              ref={posterRef}
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                pickImage(e.target.files?.[0], setPoster, 1280, 0.8);
                e.target.value = "";
              }}
            />
          </div>
        </details>
      </ModalBody>
      <ModalFoot>
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn
          variant="primary"
          onClick={save}
          loading={busy === "save"}
          disabled={!!busy || !refs}
        >
          Save changes
        </Btn>
      </ModalFoot>
    </Modal>
  );
}

import { z } from "zod";

export const CAPTION_FONTS = ["DejaVu Sans", "Anton", "Montserrat"] as const;
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #FFFFFF");

/** Output settings for a rendered clip. Shared by file and YouTube clip jobs. */
export const renderSettingsSchema = z.object({
  aspect: z.enum(["9:16", "1:1", "16:9"]).default("9:16"),
  reframe: z.enum(["auto", "crop", "blur", "fit"]).default("auto"),
  focusX: z.number().min(0).max(1).default(0.5),
  quality: z.enum(["720p", "1080p"]).default("720p"),
  /** fast: quickest encode, bigger files | balanced | high: slower encode, best picture */
  mode: z.enum(["fast", "balanced", "high"]).default("balanced"),
  fps: z.union([z.literal(24), z.literal(30), z.literal(60)]).default(30),
  captions: z.boolean().default(true),
  /** bold: short punchy word groups | highlight: yellow text | karaoke: each word lights up as it's said | boxed: text on a box | minimal: full lines */
  captionStyle: z.enum(["bold", "highlight", "karaoke", "boxed", "minimal"]).default("bold"),
  font: z.enum(CAPTION_FONTS).default("DejaVu Sans"),
  textColor: hex.default("#FFFFFF"),
  accentColor: hex.default("#FFE500"),
  position: z.enum(["bottom", "middle", "top"]).default("bottom"),
  uppercase: z.boolean().default(true),
  normalizeAudio: z.boolean().default(true),
});

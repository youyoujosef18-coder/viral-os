/**
 * The 20 styles of the stickman-video-director module, as its style picker lists them
 * (skills/directing-stickman-videos/references/style-selection.md), and which of the module's
 * reference documents the AI director reads for each.
 */
export type StickmanEngine = "A" | "B";
export type StickmanStyle = {
  id: string;
  engine: StickmanEngine;
  name: string;
  look: string;
  goodFor: string;
  /** Keys into STICKMAN_DOCS, most specific first. */
  docs: string[];
  /** B styles that need no image-generation service on the computer that renders. */
  noImageApi?: boolean;
};

export const STICKMAN_STYLES: StickmanStyle[] = [
  { id: "A1", engine: "A", name: "Classic Black & White", look: "Black or white backdrops with bold visual metaphors.", goodFor: "Science concepts, personal growth, business explainers", docs: ["a1prompts", "a1a5", "catalog"] },
  { id: "A2", engine: "A", name: "Modern Pop", look: "Crisp tech graphics or vivid colors with snappy motion.", goodFor: "AI tools, tech products, colorful adventures", docs: ["catalog", "a1a5"] },
  { id: "A3", engine: "A", name: "Prehistoric Cave", look: "Rough ink lines, cave-wall textures, and broad reactions.", goodFor: "Workplace satire, dark comedy, fables", docs: ["a3", "a1a5"] },
  { id: "A4", engine: "A", name: "Cozy Storytelling", look: "Soft light and subtle gestures in everyday settings.", goodFor: "Everyday feelings, relationships, coming-of-age stories", docs: ["a4", "a1a5"] },
  { id: "A5", engine: "A", name: "Historical Cartoon", look: "Bold outlines, expressive faces, and colorful period sets.", goodFor: "World history, past civilizations, everyday life in history", docs: ["a5"] },
  { id: "A6", engine: "A", name: "Amber Noir", look: "Amber light and deep shadows create cinematic suspense.", goodFor: "Thrillers with twists, what-if stories, modern fables", docs: ["a6", "a6prompts"] },
  { id: "A7", engine: "A", name: "Rubber Hose Animation", look: "Vintage painted sets and springy physical comedy.", goodFor: "Absurd comedy, everyday fables, music-led shorts", docs: ["a7", "a7prompts"] },
  { id: "A8", engine: "A", name: "Studio Ghibli", look: "Bright hand-painted landscapes and lively movement.", goodFor: "Journeys, everyday adventures, stories about work", docs: ["a8"] },
  { id: "A9", engine: "A", name: "Voxel Sandbox", look: "Block-built worlds, quick movement, and hands-on mechanisms.", goodFor: "Short adventures, building puzzles, rescue missions", docs: ["a9"] },
  { id: "A10", engine: "A", name: "Paper Stop Motion", look: "Cut-paper figures act on handmade props in a miniature theater.", goodFor: "Wordless fables, physical comedy, everyday surprises", docs: ["a10"] },
  { id: "B1", engine: "B", name: "Minimal Line Art", look: "Simple ink drawings and key text on a near-white canvas.", goodFor: "Educational explainers, science, product demos", docs: ["b1", "blueprints"] },
  { id: "B2", engine: "B", name: "Colorful Hand-Drawn", look: "Colorful everyday settings, fine lines, and gentle motion.", goodFor: "Sleep, habits, everyday psychology", docs: ["b2", "blueprints"] },
  { id: "B3", engine: "B", name: "Retro TV", look: "Dark screens, glowing figures, and subtle TV scanlines.", goodFor: "Curious facts, animal behavior, short mysteries", docs: ["b3", "blueprints"], noImageApi: true },
  { id: "B4", engine: "B", name: "Survival Thriller", look: "Stark light and shadow turn familiar places eerie.", goodFor: "Survival rules, urban legends, disaster escapes", docs: ["b4", "blueprints"] },
  { id: "B5", engine: "B", name: "Avatar Explainer", look: "A recurring illustrated host, bold type, and metaphors.", goodFor: "Host-led explainers, pop culture, humorous commentary", docs: ["b5", "blueprints"] },
  { id: "B6", engine: "B", name: "Meme Story Animation", look: "Exaggerated faces and quick cuts land the punchlines.", goodFor: "Strange history, scam stories, comedies with twists", docs: ["b6", "blueprints"] },
  { id: "B7", engine: "B", name: "Pixel Theater", look: "Pixel characters act in game-inspired settings.", goodFor: "Life choices, game-inspired fables, dark comedy", docs: ["b7", "blueprints"], noImageApi: true },
  { id: "B8", engine: "B", name: "Greek Mythology", look: "Hand-painted mythic settings, warm golden light, and expressive 2D characters.", goodFor: "Greek myths, legends, fables about power and fate", docs: ["b8", "blueprints"] },
  { id: "B9", engine: "B", name: "Whiteboard Animation", look: "Fine black pen strokes draw, label and edit a growing diagram on a white canvas.", goodFor: "Psychology, everyday habits, processes and comparisons", docs: ["b9", "blueprints"], noImageApi: true },
  { id: "B10", engine: "B", name: "Slice of Life", look: "White figures act out everyday choices in a cool night scene or a warm interior.", goodFor: "Phone habits, missed opportunities, small daily decisions", docs: ["b10", "blueprints"], noImageApi: true },
];

export const STICKMAN_STYLE_IDS = STICKMAN_STYLES.map((s) => s.id) as [string, ...string[]];
export const stickmanStyle = (id: string) => STICKMAN_STYLES.find((s) => s.id === id) ?? null;

export const ENGINE_INFO: Record<StickmanEngine, { name: string; summary: string; tools: string }> = {
  A: {
    name: "Model Engine",
    summary: "Describe the picture and the action in a prompt, and a video model makes the clip. You get a director's proposal, a storyboard and one ready prompt per clip.",
    tools: "Paste the prompts into Google Flow (Veo) or another video model, then edit the clips together.",
  },
  B: {
    name: "Code Engine",
    summary: "An agent animates characters, backgrounds and props with code and renders a voiced, captioned MP4 with sound effects. You get the script, the shot plan and a brief for Claude Code.",
    tools: "Renders on your computer with Claude Code, Node.js and FFmpeg, using the installed module.",
  },
};

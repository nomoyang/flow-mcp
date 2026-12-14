import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";

// First/last-frame chained storyboards. N shots need N+1 frame images: frame k is the last frame of shot k and the first
// frame of shot k+1. This module only PLANS: it returns exactly the object flow_generate takes. It never touches Flow.

export const DEFAULT_SHOT_SECONDS = 8;
const IMAGE_FILE = /\.(jpe?g|png|webp)$/i;

export const storyboardShape = {
  phase: z.enum(["frames", "videos"]).describe("'frames' queues the N+1 still images. 'videos' then queues the N clips between them."),
  project: z.string().min(1).describe("Folder name for the downloaded files, the same in both phases, e.g. 'HotelPromo'."),
  aspect_ratio: z.enum(["16:9", "9:16"]).describe("REQUIRED, and the same in both phases: the stills and the clips must share one shape. Video comes only in 16:9 or 9:16."),
  setting_card: z
    .string()
    .min(1)
    .optional()
    .describe("phase frames: text put in front of EVERY frame prompt, word for word. This is how you lock the characters, props and place: describe them once here, then each frame prompt only says what changes."),
  frames: z
    .array(z.string().min(1))
    .min(2)
    .max(31)
    .optional()
    .describe("phase frames: N+1 prompts (2 to 31) for N shots, in story order. Frame k ends shot k and starts shot k+1."),
  model: z.string().optional().describe("Model label as in flow_generate. Frames default to the newest Nano Banana; videos to Flow's current model."),
  max_credits: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Safety cap per scene (default 25). A 720p 10 s Omni clip can quote above 25 credits and is then SKIPPED, nothing spent: raise it here or per shot."),
  frame_files: z
    .array(z.string().min(1))
    .min(2)
    .max(31)
    .optional()
    .describe("phase videos: N+1 ABSOLUTE image paths (.jpeg/.jpg/.png/.webp), in story order: the file paths flow_wait returned for the frames phase."),
  shots: z
    .array(
      z.object({
        prompt: z.string().min(1).describe("What happens between the two frames: the action and the camera move."),
        duration: z.number().int().min(3).max(15).optional().describe(`Seconds, whole number 3 to 15. Default ${DEFAULT_SHOT_SECONDS}.`),
        max_credits: z.number().int().min(0).optional().describe("Cap for this shot; falls back to the top-level max_credits, then 25."),
      }),
    )
    .max(30)
    .optional()
    .describe("phase videos: exactly N shots, shot k running from frame_files[k-1] to frame_files[k]."),
  resolution: z.enum(["360p", "720p"]).optional().describe("phase videos: Omni models only."),
};

export type StoryboardInput = z.infer<z.ZodObject<typeof storyboardShape>>;

export interface PlannedScene {
  prompt: string;
  type: "image" | "video";
  aspect_ratio: "16:9" | "9:16";
  model?: string;
  max_credits?: number;
  reference_previous?: true;
  duration?: number;
  resolution?: "360p" | "720p";
  first_frame?: string;
  last_frame?: string;
}
export interface Plan {
  project: string;
  scenes: PlannedScene[];
}

function aspectOf(i: Pick<StoryboardInput, "aspect_ratio">): "16:9" | "9:16" {
  if (i.aspect_ratio !== "16:9" && i.aspect_ratio !== "9:16") {
    throw new Error(`aspect_ratio is required and must be "16:9" or "9:16" (got ${JSON.stringify(i.aspect_ratio)}): video comes in no other shape, and the frames must match it.`);
  }
  return i.aspect_ratio;
}

// Frames after the first carry the previous frame as a reference image. Worded as a plain scene description, the model
// redrew the subject each time (a paper boat's sail went from tall to flat between frames 1 and 2, seen live
// 2026-12-14). Worded as an edit of the attached image that changes one thing, the same three frames kept the boat's
// shape. One run of each wording: an indication, not a measurement.
export const EDIT_LEAD =
  "Edit the attached reference image. Keep exactly the same subject (same shape, proportions, folds, colours and size), the same props, the same place, lighting, art style, camera position and framing. Add nothing new. Change only this: ";
export const CARD_LEAD = "The locked description, unchanged: ";

function framePrompt(card: string, frame: string, index: number): string {
  if (index === 0) return card ? `${card}\n\n${frame}` : frame;
  return card ? `${EDIT_LEAD}${frame}\n\n${CARD_LEAD}${card}` : `${EDIT_LEAD}${frame}`;
}

export function planFrames(input: StoryboardInput): Plan {
  const aspect_ratio = aspectOf(input);
  const frames = input.frames;
  if (!frames || frames.length < 2) throw new Error("phase frames needs `frames`: at least 2 prompts (N shots need N+1 frames).");
  if (frames.length > 31) throw new Error(`phase frames takes at most 31 prompts, got ${frames.length}.`);
  const card = input.setting_card?.trim() ? input.setting_card.trim() : "";
  const scenes = frames.map((frame, i): PlannedScene => {
    if (!frame.trim()) throw new Error(`Frame ${i + 1} has an empty prompt.`);
    return {
      prompt: framePrompt(card, frame, i),
      type: "image",
      aspect_ratio,
      ...(input.model ? { model: input.model } : {}),
      ...(input.max_credits !== undefined ? { max_credits: input.max_credits } : {}),
      ...(i > 0 ? { reference_previous: true as const } : {}),
    };
  });
  return { project: input.project, scenes };
}

export function planShots(input: StoryboardInput): Plan {
  const aspect_ratio = aspectOf(input);
  const files = input.frame_files;
  const shots = input.shots;
  if (!files || files.length < 2) throw new Error("phase videos needs `frame_files`: at least 2 absolute image paths (N shots need N+1 frames).");
  if (!shots || !shots.length) throw new Error("phase videos needs `shots`: one entry per clip.");
  if (shots.length !== files.length - 1) {
    throw new Error(`${shots.length} shots need ${shots.length + 1} frame_files, but ${files.length} were given. Frame k ends shot k and starts shot k+1, so frame_files must hold exactly shots + 1 images.`);
  }
  files.forEach((f, i) => {
    if (!isAbsolute(f)) throw new Error(`frame_files[${i}] is not an absolute path: ${f}`);
    if (!IMAGE_FILE.test(f)) throw new Error(`frame_files[${i}] is not an image (.jpeg, .jpg, .png or .webp): ${f}`);
    if (!existsSync(f) || !statSync(f).isFile()) throw new Error(`frame_files[${i}] does not exist: ${f}`);
  });
  const scenes = shots.map((shot, k): PlannedScene => {
    const duration = shot.duration ?? DEFAULT_SHOT_SECONDS;
    if (!Number.isInteger(duration) || duration < 3 || duration > 15) throw new Error(`Shot ${k + 1}: duration must be a whole number from 3 to 15, got ${duration}.`);
    const max_credits = shot.max_credits ?? input.max_credits;
    return {
      prompt: shot.prompt,
      type: "video",
      aspect_ratio,
      duration,
      first_frame: files[k],
      last_frame: files[k + 1],
      ...(input.model ? { model: input.model } : {}),
      ...(input.resolution ? { resolution: input.resolution } : {}),
      ...(max_credits !== undefined ? { max_credits } : {}),
    };
  });
  return { project: input.project, scenes };
}

export function planStoryboard(input: StoryboardInput): Plan {
  return input.phase === "frames" ? planFrames(input) : planShots(input);
}

export const FRAMES_NEXT =
  "Frames are queued in order. Call flow_wait until finished is true and use each job's file path (do not guess names: the files are numbered after whatever the folder already holds). Look at the frames, flow_retry any that failed (with no ids it re-queues every failed job in order), then call flow_storyboard again with phase \"videos\", the same project and aspect_ratio, frame_files = those paths in story order, and one shot per gap.";
export const VIDEOS_NEXT = "Clips are queued in order. Call flow_wait until finished is true; the clip paths come back in each job's files, ready for flow_assemble.";

/** Image model used by the Codex image_generation tool unless the client picks one. */
export const DEFAULT_IMAGE_MODEL = "gpt-image-2.5-flare";

/** Responses model that drives the image tool when the client names an image model. */
export const DEFAULT_IMAGE_DRIVER_MODEL = "gpt-6.2-sol";

export function isImageModel(model: string): boolean {
  return model.startsWith("gpt-image");
}

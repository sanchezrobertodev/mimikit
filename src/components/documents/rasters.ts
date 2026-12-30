export const raster = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i;
// 12 MiB of native image bytes plus base64 overhead and URI headers. Count copies too.
export const imageBudget = 17 * 1024 * 1024;

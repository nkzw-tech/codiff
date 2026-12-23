/** Reads a gzipped, base64-encoded script element. */
export const unpack = async (id: string) => {
  const encoded = document.getElementById(id)!.textContent.trim();
  const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
  return new Response(
    new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
  ).text();
};

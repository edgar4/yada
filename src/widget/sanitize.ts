const allowedTags = new Set(
  (
    "a abbr b blockquote br button caption code col colgroup dd del details dfn div dl dt em figcaption figure " +
    "h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q s samp small span strong sub summary sup table " +
    "tbody td tfoot th thead time tr u ul var wbr"
  ).split(" "),
);
const tagAttributes: Record<string, readonly string[]> = {
  a: ["href", "target", "rel", "hreflang"],
  button: ["disabled"],
  col: ["span"],
  colgroup: ["span"],
  details: ["open"],
  img: ["src", "alt", "width", "height"],
  ol: ["start", "reversed", "type"],
  td: ["colspan", "rowspan", "headers"],
  th: ["colspan", "rowspan", "headers", "scope"],
  time: ["datetime"],
};
const globalAttributes = new Set([
  "class",
  "title",
  "lang",
  "dir",
  "role",
  "part",
]);
const urlAttributes = new Set(["href", "src"]);
export function safeUrl(url: string): boolean {
  // eslint-disable-next-line no-control-regex
  const compact = url.replace(/[\u0000- \u007f-\u009f]/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)?.[1]?.toLowerCase();
  return (
    !scheme ||
    ["http", "https", "mailto", "tel", "blob"].includes(scheme) ||
    /^data:image\/(png|jpe?g|gif|webp);/i.test(compact)
  );
}
function cleanElement(element: Element): void {
  const tag = element.localName;
  for (const { name, value } of [...element.attributes]) {
    const attribute = name.toLowerCase();
    const permitted =
      globalAttributes.has(attribute) ||
      attribute.startsWith("aria-") ||
      attribute.startsWith("data-") ||
      tagAttributes[tag]?.includes(attribute);
    if (!permitted || (urlAttributes.has(attribute) && !safeUrl(value)))
      element.removeAttribute(name);
  }
  if (tag === "button") element.setAttribute("type", "button");
  if (tag === "a" && element.hasAttribute("target"))
    element.setAttribute("rel", "noopener noreferrer");
}
const allowed = (element: Element) =>
  element.namespaceURI === "http://www.w3.org/1999/xhtml" &&
  allowedTags.has(element.localName);
export function sanitize<T extends Node>(root: T): T | undefined {
  if (root instanceof Element && !allowed(root)) return undefined;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  const elements: Element[] = [];
  if (root instanceof Element) elements.push(root);
  while (walker.nextNode()) elements.push(walker.currentNode as Element);
  for (const element of elements) {
    if (allowed(element)) cleanElement(element);
    else element.remove();
  }
  return root;
}

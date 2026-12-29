import { Readability } from "@mozilla/readability";

function extract() {
  const clone = document.cloneNode(true) as Document;
  const originals = document.images;
  Array.from(clone.images).forEach((image, i) => {
    const source = originals[i];
    const declared = ["width", "height"].map((k) => image.getAttribute(k) ?? "");
    if (
      declared.some((v) => /^[012](px)?$/.test(v)) ||
      !source?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
      [source.width, source.height, source.naturalWidth, source.naturalHeight].some(
        (n) => n > 0 && n <= 2,
      )
    )
      image.remove();
  });
  for (const e of clone.querySelectorAll("form,iframe,object,embed,svg,math,template")) e.remove();
  const article = new Readability(clone, { serializer: (node) => node }).parse();
  if (!article?.content) return;
  const out = document.implementation.createHTMLDocument(article.title || document.title);
  const heading = out.createElement("h1");
  heading.textContent = out.title;
  const credit = out.createElement("header");
  credit.textContent = [article.siteName || location.hostname, article.byline]
    .filter(Boolean)
    .join(" · ");
  out.body.append(credit, heading);
  const tags = new Set(
    "div section article p h1 h2 h3 h4 h5 h6 blockquote pre code em strong b i sub sup s br hr ol ul li dl dt dd table caption thead tbody tfoot tr td th figure figcaption img a".split(
      " ",
    ),
  );
  const discard =
    /^(script|style|noscript|form|button|input|textarea|select|iframe|object|embed|audio|video)$/;
  function copy(node: Node, parent: HTMLElement) {
    if (node.nodeType === Node.TEXT_NODE) return parent.append(node.textContent ?? "");
    if (!(node instanceof HTMLElement)) return;
    const tag = node.localName;
    if (discard.test(tag)) return;
    let target = parent;
    if (tags.has(tag)) {
      target = out.createElement(tag);
      if (tag === "img" || tag === "a") {
        const attr = tag === "img" ? "src" : "href";
        const raw = node.getAttribute(attr);
        const url = raw && URL.parse(raw, document.baseURI);
        if (url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
          target.setAttribute(attr, url.href);
        else if (tag === "img") return;
        if (tag === "img") target.setAttribute("alt", node.getAttribute("alt") ?? "");
      }
      const spans = ["td", "th"].includes(tag) ? ["colspan", "rowspan"] : [];
      for (const name of tag === "ol" ? ["start"] : spans) {
        const value = node.getAttribute(name);
        if (value && /^\d{1,3}$/.test(value)) target.setAttribute(name, value);
      }
      parent.append(target);
    }
    for (const child of node.childNodes) copy(child, target);
  }
  copy(article.content, out.body);
  return out.documentElement.outerHTML;
}
Object.assign(globalThis, { extract });

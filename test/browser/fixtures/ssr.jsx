import React from "react";
import { renderToString } from "react-dom/server";
import { Article, Document, InnerHtmlArticle } from "./page.jsx";

const shell = (kind, rootId, body, script) =>
  `<!doctype html><html lang="en" data-fixture="${kind}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Fixture</title></head><body><main><div id="${rootId}">${body}</div></main>${script}</body></html>`;
const client = '<script src="/client.js"></script>';

export function pages() {
  return {
    pages: shell("pages", "__next", renderToString(<Article />), client),
    inner: shell("inner", "__next", renderToString(<InnerHtmlArticle />), client),
    plain: shell("plain", "root", renderToString(<Article />), client),
    late: shell("late", "root", renderToString(<Article />), client),
    static: shell("static", "root", renderToString(<Article />), ""),
    // React renders the doctype-less document; the attribute lets the client pick the fixture.
    app: "<!doctype html>" + renderToString(<Document />).replace("<html", '<html data-fixture="app"'),
  };
}

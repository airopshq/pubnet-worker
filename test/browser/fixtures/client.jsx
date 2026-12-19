import React from "react";
import { hydrateRoot } from "react-dom/client";
import { Article, Document, InnerHtmlArticle } from "./page.jsx";

window.__errors = [];
const onRecoverableError = (e) => window.__errors.push(String(e && e.message).slice(0, 200));
const kind = document.documentElement.dataset.fixture;
const run = () => {
  if (kind === "app") hydrateRoot(document, <Document />, { onRecoverableError });
  else hydrateRoot(document.getElementById(kind === "plain" ? "root" : "__next"), kind === "inner" ? <InnerHtmlArticle /> : <Article />, { onRecoverableError });
};
// "late" has no React markers and hydrates after load, so React finds the unit in place and removes it.
if (kind === "late") setTimeout(run, 1500);
else run();

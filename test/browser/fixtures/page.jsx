import React from "react";

export const PARAGRAPHS = [
  "Startups usually pick a CRM on price first.",
  "Pipelines matter more once a second seller joins.",
  "Integrations decide whether the CRM stays in use.",
  "Reporting is where most free plans stop.",
  "Pick the one your team will open every day.",
];

export function Article() {
  return (
    <article className="post">
      <h1>Best CRM for startups</h1>
      {PARAGRAPHS.map((p) => (
        <p key={p}>{p}</p>
      ))}
    </article>
  );
}

const html = PARAGRAPHS.map((p) => `<p>${p}</p>`).join("");

/** CMS-style body: React owns the wrapper, not the paragraphs. */
export function InnerHtmlArticle() {
  return <article className="post" dangerouslySetInnerHTML={{ __html: `<h1>Best CRM for startups</h1>${html}` }} />;
}

/** App Router style: React renders and hydrates the whole document. */
export function Document() {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <title>Fixture</title>
        <script src="/_next/static/chunks/app.js" async />
      </head>
      <body>
        <main>
          <Article />
        </main>
      </body>
    </html>
  );
}

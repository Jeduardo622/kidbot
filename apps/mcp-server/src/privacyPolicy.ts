const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character] ?? character,
  );

const title = 'Kidbot Privacy Policy';
const lastUpdated = 'December 2, 2026';
const sections = [
  {
    "title": "Availability",
    "paragraphs": [
      "Hosted child processing is disabled in this release. The hosted widget has been retired. Family signup, consent submission, device activation, export and deletion requests are unavailable in this release."
    ]
  },
  {
    "title": "Earlier prototype data",
    "paragraphs": [
      "Earlier deployments supported Redis profiles and activity history, public Supabase image URLs, OpenAI generation and browser speech services. Some older public image URLs may still reach stored objects."
    ]
  },
  {
    "title": "Retention and deletion",
    "paragraphs": [
      "Historical records, image objects and copies on devices or in processor backups may still exist. The retention and deletion status of these copies is unverified."
    ]
  },
  {
    "title": "Contact",
    "paragraphs": [
      "A verified private operator contact is required before hosted family onboarding opens. Keep names, account details, verification evidence and deletion requests out of public issues."
    ]
  }
] as const;
const closing = "Privacy and legal review is required before public launch.";

export const privacyPolicyMarkdown = [
  `# ${title}`,
  `Last updated: ${lastUpdated}`,
  ...sections.flatMap((section) => [
    `## ${section.title}`,
    ...section.paragraphs,
  ]),
  closing,
].join('\n\n') + '\n';

const renderedSections = sections
  .map(({ title: sectionTitle, paragraphs }) => {
    const renderedParagraphs = paragraphs
      .map(paragraph => `<p>${escapeHtml(paragraph)}</p>`)
      .join('');
    return `<section><h2>${escapeHtml(sectionTitle)}</h2>${renderedParagraphs}</section>`;
  })
  .join('');

export const privacyPolicyHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${escapeHtml(title)}</title><style>body{font-family:system-ui,sans-serif;line-height:1.55;margin:0 auto;max-width:760px;padding:32px 20px;color:#172033}h1,h2{line-height:1.2}a{color:#075dad}</style></head><body><main><h1>${escapeHtml(title)}</h1><p>Last updated: ${escapeHtml(lastUpdated)}</p>${renderedSections}<p>${escapeHtml(closing)}</p></main></body></html>`;

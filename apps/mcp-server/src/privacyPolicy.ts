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
      "Hosted child processing is disabled in this release. The first-party family experience runs with invented accounts, private loopback services and a local synthetic processor. The retired widget cannot start a child session."
    ]
  },
  {
    "title": "Parent setup and consent",
    "paragraphs": [
      "The family setup service uses a verified adult contact and a stable identity from the sign-in provider. A separate signed consent receipt records the notice, recipient version and purposes the parent accepted. Recovery and significant changes require fresh evidence."
    ]
  },
  {
    "title": "Play and optional choices",
    "paragraphs": [
      "Each player has an age band and preset display choice. The local service uses approved input for the selected activity, keeps raw play input out of durable work queues, and limits results to the authorized device. Activity history, microphone input and speech playback have separate choices. Microphone and remote speech are disabled in the family installation."
    ]
  },
  {
    "title": "Retention and deletion",
    "paragraphs": [
      "Private results and generated assets in the local installation expire after 24 hours. Optional activity history expires after 30 days per event. Viewing history does not extend that deadline. The service can retain restricted audit evidence to substantiate a consent or deletion decision.",
      "Family settings lets an authenticated parent export data or request deletion for one player or the family. Access is blocked when deletion starts. The status report tracks the active store, private objects, processors and backups separately. An unknown processor outcome remains pending. Copies previously downloaded to a device remain there."
    ]
  },
  {
    "title": "Earlier prototype data",
    "paragraphs": [
      "Earlier deployments supported Redis profiles, public Supabase image URLs, OpenAI generation and browser speech services. Old PINs and profile tokens cannot claim a family account or past assets. Retiring an endpoint does not remove an existing object, a browser copy or a processor backup. Operators must reconcile that inventory privately."
    ]
  },
  {
    "title": "Contact",
    "paragraphs": [
      "Use Family settings in the synthetic installation. A verified private operator contact and jurisdiction-specific notice are required for hosted onboarding. Keep names, account details, verification evidence and deletion requests out of public issues."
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

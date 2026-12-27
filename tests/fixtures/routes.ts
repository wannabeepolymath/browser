export type FixtureRoute = {
  path: string;
  purpose: string;
  testIds: readonly string[];
};

const sites = [
  [
    "/article",
    "Read a field report and extract its observations.",
    "article contents findings-link table-link findings observations field-note related",
  ],
  [
    "/form",
    "Register for a workshop in three steps.",
    "registration step-1 name email next step-2 workshop back review step-3 summary edit submit error confirmation confirmation-id",
  ],
  [
    "/dashboard",
    "Watch counters and station rankings change.",
    "tick samples alerts rankings north east south west",
  ],
  [
    "/shop",
    "Buy field supplies with a synthetic card.",
    "products add-book add-pen cart quantity total clear checkout payment card expiry cvv place-order order-status order-id",
  ],
  [
    "/booking",
    "Hold and book a timed visit.",
    "slots slot-9 slot-10 deadline remaining book booking-status booking-unknown booking-id bookings",
  ],
  ["/auth", "Sign in to a private station account.", "login username password sign-in login-error"],
  ["/permissions", "Check permission status for hosted pages.", "status probe"],
  [
    "/quiet",
    "Check focus, dialogs and muted playback.",
    "station reading tone",
  ],
  [
    "/popup",
    "Try windows, dialogs and permission requests.",
    "open-one open-many blank alert confirm prompt beforeunload leave fullscreen mail custom notifications camera microphone location",
  ],
  ["/exports", "Download station reports.", "link header blob data large"],
  [
    "/files",
    "Upload samples and download generated files.",
    "upload-single single send-single single-result upload-multiple multiple send-multiple multiple-result small large attachment download",
  ],
  ["/scroll", "Scroll through numbered observations.", "items sentinel count"],
  ["/drafts", "Save a field note for other tabs in this session.", "note save status"],
  ["/canvas", "Hit targets at specific coordinates.", "canvas hits"],
  [
    "/responsive",
    "Inspect viewport and preference changes.",
    "breakpoint color-scheme reduced-motion layout",
  ],
  ["/slow", "Exercise delayed, stalled and failing requests.", "delay never flaky error"],
  [
    "/collab",
    "Edit a versioned field note with another client.",
    "record version text save reload status",
  ],
  [
    "/media",
    "Check autoplay and clipboard access.",
    "audio video audio-status video-status clipboard write read write-status read-status",
  ],
] as const;

export const routes: FixtureRoute[] = [
  {
    path: "/",
    purpose: "Browser test sites",
    testIds: ["title", ...sites.map(([path]) => "link-" + path.slice(1))],
  },
  ...sites.map(([path, purpose, ids]) => {
    const testIds = ids.split(" ");
    const results =
      path === "/popup" || path === "/slow" ? testIds.map((id) => id + "-result") : [];
    return { path, purpose, testIds: ["home", "title", ...testIds, ...results] };
  }),
];

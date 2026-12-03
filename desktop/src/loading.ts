const LOADING_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'"
    />
    <title>pb-tokei</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #f6f7f9;
        --fg: #1b1f24;
        --track: rgba(27, 31, 36, 0.14);
        --accent: #2f6feb;
      }

      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #16181d;
          --fg: #eef1f5;
          --track: rgba(238, 241, 245, 0.16);
          --accent: #6ea8fe;
        }
      }

      * {
        box-sizing: border-box;
      }

      html,
      body {
        height: 100%;
        margin: 0;
        background: var(--bg);
        color: var(--fg);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        user-select: none;
        -webkit-app-region: drag;
      }

      main {
        height: 100%;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 14px;
        padding: 24px;
        text-align: center;
      }

      .spinner {
        width: 24px;
        height: 24px;
        border: 2.5px solid var(--track);
        border-top-color: var(--accent);
        border-radius: 50%;
        animation: spin 0.8s linear infinite;
      }

      p {
        margin: 0;
        font-size: 14px;
        font-weight: 500;
        color: var(--fg);
      }

      @keyframes spin {
        to {
          transform: rotate(360deg);
        }
      }
    </style>
  </head>
  <body>
    <main>
      <div class="spinner" aria-hidden="true"></div>
      <p>Starting pb-tokei...</p>
    </main>
  </body>
</html>`;

export function loadingWindowDataUrl(): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(LOADING_HTML)}`;
}

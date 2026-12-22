# UI design system

The approved light theme is defined in [index.css](../frontend/src/index.css). [App.css](../frontend/src/App.css) supplies the shared shell, dashboard, and form styles. Monitor-specific layout lives in [monitors.css](../frontend/src/features/monitors/monitors.css).

## Tokens

| Role | CSS property | Value |
| --- | --- | --- |
| Page and surface | `--background`, `--surface` | `#fafafa`, `#ffffff` |
| Structural and control borders | `--border`, `--control-border` | `#e4e4e7`, `#82828c` |
| Text and secondary text | `--text`, `--secondary-text` | `#18181b`, `#71717a` |
| Primary action and its text | `--button`, `--button-text` | `#18181b`, `#ffffff` |
| Links and focus | `--accent` | `#2563eb` |
| Hover surface | `--hover-surface` | `#f4f4f5` |
| Success and surface | `--success`, `--success-surface` | `#15803d`, `#f0fdf4` |
| Warning and surface | `--warning`, `--warning-surface` | `#a16207`, `#fffbeb` |
| Error and surface | `--error`, `--error-surface` | `#b91c1c`, `#fef2f2` |

- Inter is used when installed locally, followed by system sans-serif fonts. Body text is 14 px with a 1.5 line height. Page headings are 28 px, authentication headings are 26 px, and secondary text is 12–13 px. Reserve monospace for short technical values such as HTTP methods.
- Spacing uses 4, 8, 12, 16, 20, 24, 32, and 40 px tokens. Panels use an 8 px radius and controls a 6 px radius. Use thin neutral borders and reserve the shadow for the elevated row action panel.
- Controls use compact labels and 44 px button and input heights. Decorative outline icons are 16 px, hidden from assistive technology, and paired with visible text or an accessible name.

## Workspace layout

At 760 px the shell shows the 232 px sidebar alongside the main content. At narrower widths the header shows a navigation disclosure. Scope page links to the workspace and dashboard section links to the dashboard. The overview cards use one column below 460 px of content, two from 460 px, and three from 696 px.

The monitor table uses a caption and row and column headers. Below 480 px of content, each row groups method, stored status, and activity with its name. Actions remain in their own column. Filters wrap to additional rows as needed. Check reflow at 320, 390, 768, 960, 1280, and 1440 px. Keep destination URLs in the form and give long monitor names space to wrap.

## Interaction and accessibility

- Label fields and controls explicitly. Keep the blue 2 px focus outline visible. Associate errors with fields and move focus to the first invalid input. Announce loading, confirmed changes, and errors in the relevant region.
- Use explicit status and activity text alongside color. Stored status describes the saved record. Activity describes configuration.
- Use the row's named Actions disclosure for edit, enable or disable, and delete. Escape closes the disclosure. The delete dialog starts on Cancel, contains Tab focus, reads its cascade warning, and restores focus to the row control or the page heading.
- Password visibility uses a labelled Show or Hide control, starts masked, and re-masks on submission. Preserve native password autocomplete behavior.
- Differentiate an empty account, no filter matches, failed requests, and writes awaiting confirmation. Explain ambiguous write outcomes and provide a server check before retry.

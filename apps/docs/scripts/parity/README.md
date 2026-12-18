# Docs migration parity

Build both renderers from the same committed docs and external source pins.
Compare the generated Docusaurus site and the candidate Next production build
from the repository root.

```sh
python3 apps/docs/scripts/parity/check.py LEGACY_BUILD apps/docs/.next \
  --catalog apps/docs/docs/.catalog.json \
  --dispositions apps/docs/scripts/parity/dispositions.json \
  --output /tmp/docs-parity.json
```

Use `--candidate-legacy` to compare the Docusaurus build to itself as a control.
The candidate defaults to the `public/` directory beside `.next` for static
assets. Pass `--public DIR` when the directories were copied separately.

Provide `--dispositions FILE` for reviewed public route changes. The file is a
JSON object keyed by the previous URL for retirements and redirects, and by
the candidate URL for additions.

```json
{
  "/docs/tags/old-topic": {
    "action": "redirect",
    "target": "/docs/tags",
    "reason": "The shared tag index takes over this topic."
  },
  "/docs/obsolete": {
    "action": "retire",
    "reason": "The retired utility has no public replacement."
  },
  "/docs/new-guide": {
    "action": "add",
    "reason": "Approved new guide in this candidate."
  }
}
```

Redirect dispositions are checked against exact Next build redirect entries.
Retirements require the route to be absent from emitted pages and redirects.
Use a mounted server test for HTTP response status, dynamic redirects, search,
and deployed assets. Existing broken article links are reported separately
from new occurrences. Changed counts of rendered article elements are hints
for review.

Exit status 0 means the artifacts meet the checks. Status 1 indicates parity
issues, and status 2 indicates an unreadable or invalid input.

```sh
python3 -m unittest discover -s apps/docs/scripts/parity -p 'test_*.py'
```

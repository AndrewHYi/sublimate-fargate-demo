# Contributing

Each new uploader dependency belongs in a separately licensed open-source GitHub project with its own tests, CI/CD, packaged entry point, contribution guide and security reporting policy. Install it at a full Git commit and record its package name in the catalog. Every new uploader must have a registered, runnable demo and pass the shared security and browser checks. Register its ID and bare display name in `implementations/catalog.json` and provide its entry point at `implementations/<id>/index.js`. Open `/a/sublimate/?scenario=success&implementation=<id>` in the proof stack to run the same bundle that the tests exercise. [Contributor walkthrough](https://github.com/AndrewHYi/nr-fargate-lb-sign-research/blob/main/docs/add-an-implementation.md#required-module-qa) · [Uploader QA skill](https://github.com/AndrewHYi/nr-fargate-lb-sign-research/blob/main/.agents/skills/uploader-qa/SKILL.md)

Run the child checks with Node 24.

```sh
npm ci
npm run test:security
npm test
npx --no-install playwright install chromium
npm run test:browser
```

The security command audits production npm dependencies and fails on high or critical advisories. The browser suite builds every catalog entry and exercises three outcomes with local task signers.

| Outcome | Required evidence |
| --- | --- |
| Success | The selected uploader sends each part to its exact issued URL with the signed SHA-256 checksum. The stored image matches the source. |
| Mid-upload cancellation | After one part succeeds, cancelling an in-flight PUT rejects the upload, aborts the multipart session and leaves no object or image link. |
| Persistent PUT denial | Storage returns HTTP 403. The upload stays pending until the backend acknowledges abort, then rejects without completing the object or requesting an image link. |

The fixture checks application console arguments and trace rows for private test values. Add tests for module-specific behavior such as retrying a lost completion receipt. Include the demo ID, revision and check results in the pull request. The parent guide covers the real-storage proof and publication steps.

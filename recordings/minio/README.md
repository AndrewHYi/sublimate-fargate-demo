# Recorded on MinIO

The same reverse proxy routes signing for parts 1–5 to task A and part 6 to task B in both mixed-task demos. The control keeps A throughout. Each receipt contains the tested source revisions, HTTP results and storage checks.

| Scenario | Files | Observed result |
| --- | --- | --- |
| B signs part 6 | [Video](success.webm) · [Receipt](success.json) | All six PUTs succeeded and the downloaded 36 MiB matched the fixture’s SHA-256. |
| Cancel after part 1 | [Video](cancel.webm) · [Receipt](cancel.json) | The promise rejected. MinIO listed zero completed objects and zero remaining multipart uploads at the key. |

The storage service validates each signature. The local adapter mirrors the signed checksum query parameter into the header this MinIO release expects. [Watch the comparison](https://andrewyi.xyz/nr-fargate-lb-sign-research/#after) · [Reproduce this run](https://github.com/AndrewHYi/nr-fargate-lb-sign-research/tree/02ec8027b7419de733258ac9b755b13f7d176082/proof/compatible)

# Security policy

## Reporting a vulnerability

Please do not open a public issue for security problems.

Report it privately through GitHub: go to the repository's **Security** tab and choose **Report a vulnerability**. Include what you found, how to reproduce it, and the impact you expect.

You will get an acknowledgement within 3 working days and an assessment within 10. Fixes for confirmed issues are released as soon as they are ready, with credit to the reporter unless you ask otherwise.

## Supported versions

Security fixes go into the latest release of the `aivoy` npm package and the `main` branch.

## Scope

In scope: this repository's code, the published `aivoy` package and the Docker image built from this repository. Out of scope: third-party services aivoy connects to (LLM providers, GitHub and Google sign-in, hosting platforms) and deployments you do not operate.

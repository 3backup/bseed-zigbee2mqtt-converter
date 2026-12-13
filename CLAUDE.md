# Contribution and release checks

Limit the converter to the documented model and manufacturer pair. Use fictional frames and mock endpoints. Never commit device addresses, logs, network credentials or household configuration. Do not send live movement commands as part of testing. Run `npm ci --ignore-scripts` followed by `npm test`. Review the complete diff before a release.

Identify the approved GitHub repository, target ref and commit. Check staged, unstaged and untracked files. Fetch and compare local and remote versions and divergence. Re-read GitHub after publication and verify downloaded assets against the tested commit.

There is no hosted application, production database or hardware deployment in this release. If added, require checks for the GitHub ref, actual deployed version and database identity, schema, migrations and versioned configuration. Compare local and production databases before writes. Stop on discrepancies. Verify each target independently after release. Require separate authorization and recovery planning for destructive operations.

# Model file access policy

The HTTP API and stdio MCP use the same project directory policy from
`@mechflow/files`. Select an existing, ordinary directory with `--models <dir>`.
The web server still defaults to `./models`. The configured directory itself
must not be a symbolic link or junction. A missing or unavailable directory
lists no models and is not created by a model write.

- Use root-relative IDs, such as `Economy/库存.yml`. Both listings emit `/`;
  model path inputs also accept `\` as a separator for existing clients. Names
  can include Unicode and internal spaces. Absolute paths, empty or dot
  segments, nonportable filesystem names, and private staging names are not
  model IDs.
- Only ordinary `.yaml` / `.yml` files (case-insensitive suffix) are models.
  The same check applies to listings, reads, reports, simulation, search, and
  writes. A YAML file that fails model validation is still readable in its
  original text; writes still require a valid model.
- Every existing component below the root is checked before use. Links,
  including Windows junctions, are not accepted even if their target is inside
  the project. Ordinary hard links are excluded too. The writer may briefly
  have two names for one inode during atomic publication; only a verified
  model/scratch pair (or two scratch names for the same model) in the same
  directory is allowed, and scratch names are never presented as model IDs.
- Moving a folder or exporting a ZIP requires a tree of ordinary directories
  and model files; unsupported members reject the operation rather than
  producing a partial backup. ZIP import likewise accepts model files, folder
  entries and the existing manifest. It does not rewrite an archive or its
  source files. Empty folders and original YAML bytes are preserved.

HTTP hides disallowed read paths behind “model not found” and refuses invalid
write paths. MCP returns a tool error without exposing the filesystem path.
Overwrite and version-conflict behavior are unchanged in this batch.

This policy is for a local project, not a filesystem sandbox. Keep the root and
its ancestors under trusted OS permissions and do not put unexpected mounts
under it. The checks are not a guarantee against other OS users concurrently
replacing directories, nor do they replace authentication or restrict the
server process's OS privileges. Do not expose the unauthenticated service to
untrusted clients.

# Installing Catalase

Current release: **0.0.06-Alpha.2**. Alpha software: expect rough edges, and
please report them.

## Windows

1. Download `Catalase-Setup-<version>.exe` from the
   [Releases page](https://github.com/betagalmalabs-cyber/Catalase-Build/releases).
2. Optional: compare its SHA-256 with `SHA256SUMS.txt` from the same release
   (`certutil -hashfile Catalase-Setup-<version>.exe SHA256`).
3. Run it. If Windows shows **"Windows protected your PC"**, click
   **More info**, then **Run anyway**.

   The 0.0.01-Alpha installer is **not code-signed**, so Windows also shows
   "Unknown publisher". That is expected for this alpha. Because there is no
   signature to inspect, download only from the Releases page above and use
   the checksum in step 2 to confirm the file matches what was published.
4. Pick an install folder. By default Catalase installs for your user only,
   so no administrator prompt appears. If you choose to install for all
   users, it installs under `C:\Program Files\Catalase` and Windows asks for
   administrator approval.

If you have an older development build (1.0.x), uninstall it first.

## Linux

- **AppImage** (recommended, updates itself): `chmod +x Catalase-*.AppImage`
  and run it.
- **.deb**: `sudo apt install ./Catalase-*.deb`. A .deb cannot update itself;
  download the next release to upgrade.

## Updates

Catalase checks for a new version shortly after it starts and then every few
hours, and downloads it in the background. It is never installed without you:
**Settings > About** shows **Restart to update** when one is ready. You can
check on demand from **Help > Check for Updates...**, or turn automatic
checks off in Settings > About.

Updates are available from the Windows installer and the Linux AppImage.

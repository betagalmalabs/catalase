# Installing Catalase

Current release: **1.0.0-Alpha.8**. Alpha software: expect rough edges, and
please report them.

Download every installer (Windows, AppImage, `.deb`, `.rpm`) from the
[download page](https://catalase.dev/download.html).

## Windows

1. Go to the [download page](https://catalase.dev/download.html), choose Windows, and register (free): enter
   your name and email, agree, and open the link we email you. Then download
   `Catalase-<version>-win-x64-setup.exe`. Catalase needs no account to run;
   registration is for official downloads and updates.
2. Optional: compare its SHA-256 with `SHA256SUMS.txt` attached to the
   matching [GitHub release](https://github.com/betagalmalabs/catalase/releases)
   (releases carry the release notes and checksums only, never the installers)
   (`certutil -hashfile Catalase-<version>-win-x64-setup.exe SHA256`).
3. Run it. If Windows shows **"Windows protected your PC"**, click
   **More info**, then **Run anyway**.

   The 0.0.01-Alpha installer is **not code-signed**, so Windows also shows
   "Unknown publisher". That is expected for this alpha. Because there is no
   signature to inspect, download only from the page in step 1 and use the
   checksum in step 2 to confirm the file matches what was published.
4. Pick an install folder. By default Catalase installs for your user only,
   so no administrator prompt appears. If you choose to install for all
   users, it installs under `C:\Program Files\Catalase` and Windows asks for
   administrator approval.

If you have an older development build (1.0.x), uninstall it first.

## Linux

- **AppImage** (recommended, updates itself): `chmod +x Catalase-*.AppImage`
  and run it.
  If it takes a minute or more to open a window (seen on Fedora 45 with the
  COSMIC desktop), the AppImage's compressed mount is slow on your machine. Run
  it unpacked instead: `./Catalase-*.AppImage --appimage-extract-and-run`, or
  extract it once with `--appimage-extract` and start `squashfs-root/AppRun`.
- **.deb** (Debian, Ubuntu): `sudo apt install ./Catalase-*-linux-x64.deb`. A .deb cannot update
  itself; download the next release to upgrade.
- **.rpm** (Fedora, RHEL, openSUSE): `sudo dnf install ./Catalase-*-linux-x64.rpm`. Prefer
  it over the AppImage on Fedora. It installs unpacked on disk and starts fast; like the
  .deb it cannot update itself.

## Updates

Catalase checks for a new version shortly after it starts and then every few
hours, and downloads it in the background. It is never installed without you:
**Settings > About** shows **Restart to update** when one is ready. You can
check on demand from **Help > Check for Updates...**, or turn automatic
checks off in Settings > About.

Updates are available from the Windows installer and the Linux AppImage.

**Activate updates once.** Official updates come from the registered-users
server, so the installed app needs its own key: open **Settings > About**,
choose **Activate updates**, and approve the code shown in the app on the page
that opens (sign in with the same email). The key is stored in your operating
system's credential store, belongs to this installation only, and can be
removed with **Deactivate**. Without it Catalase keeps working; it just does
not receive updates. An account can activate up to five installations. A
build made from source has no update server and shows no activation option.

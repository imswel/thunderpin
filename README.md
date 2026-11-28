# Thunderpin

[**Download the latest release**](https://github.com/imswel/thunderpin/releases/latest)

Thunderpin is a Thunderbird add-on that keeps pinned emails at the top of your inbox and unified inbox. It supports Thunderbird 160.x and 161.x on Windows.

## Install

1. Download the `thunderpin-*.xpi` file from the release's **Assets** section.
2. In Thunderbird, open **Add-ons and Themes**.
3. Click the gear icon, choose **Install Add-on From File**, and select the XPI.

Install newer releases over your existing copy to keep your pins.

## Pin and unpin emails

- Hover over an email or focus its pin button with the keyboard to reveal an outline pin. Activate it to pin the email.
- Choose the solid pin to unpin an email. You can also right-click a message and choose **Pin** or **Unpin**.
- Pinned emails appear first in Cards View and Table View. Each group is sorted newest first. Removing the last pin restores the previous sort and grouping.

## Permissions and privacy

Thunderpin uses a Thunderbird Experiment API to integrate pin controls and sorting with the native message list. Thunderbird therefore displays an unrestricted-access permission prompt. Pin records are stored in your local Thunderbird profile, and the add-on makes no network requests.

## Build

From the repository root on Windows, run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\build.ps1
```

The script writes the installable XPI to `dist/`.

## License

[MIT](LICENSE)

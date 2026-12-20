# fedora-scp

`~/.ssh/config`에 적어둔 기기들을 불러와서 쓰는 간단한 SSH/SFTP 파일 탐색기입니다.

## 빌드

1. Rust(`rustup`) 설치.

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

2. 개발 패키지 설치.

Fedora:
```bash
sudo dnf install -y gcc gtk3-devel webkit2gtk4.1-devel openssl-devel librsvg2-devel libappindicator-gtk3-devel
```

Ubuntu / Debian:
```bash
sudo apt install -y build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev libwebkit2gtk-4.1-dev
```

macOS:
```bash
xcode-select --install
```

3. 빌드:
```bash
cd src-tauri
cargo build --release
```

결과물은 `src-tauri/target/release/fedora-scp`에 나옴.

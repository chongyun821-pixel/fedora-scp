# fedora-scp

`~/.ssh/config`에 적어둔 기기들을 불러와서 쓰는 간단한 SSH/SFTP 파일 탐색기입니다. Rust + Tauri로 만들었고 화면은 GNOME 파일 탐색기 비슷하게 맞췄습니다. Node.js는 필요 없습니다.

기기별로 기본 폴더 여러 개 저장해 두고, 새 폴더/파일 만들고, 파일 끌어다 넣거나 빼고, 가벼운 텍스트·이미지 파일은 바로 열어보는 용도로 씁니다. 캐시 대신 업로드할 때 목록에 먼저 띄워놓고 뒤에서 전송합니다.

## 빌드

Rust(`rustup`)가 없으면 먼저 설치합니다.

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

OS에 맞는 개발 패키지를 깝니다.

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

빌드:
```bash
cd src-tauri
cargo build --release
```

결과물은 `src-tauri/target/release/fedora-scp`에 나옵니다.

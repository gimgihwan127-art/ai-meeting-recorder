# AI 회의 녹음기 (Android 앱, Gemini)

서버 없이 휴대폰에서 동작합니다. 화면을 꺼도 녹음·전사·회의록 작성이 계속됩니다(포그라운드 서비스).

## 설치
1. `AI-회의녹음기-v1.1.apk`를 휴대폰으로 옮기고 탭
2. "출처를 알 수 없는 앱 설치" 허용 → 설치
3. 앱 실행 → ⚙️ 설정 → Gemini API 키 입력 → "키 확인" → 저장

## 소스 구조
- `www/` — 앱 화면과 기능 (HTML/CSS/JS)
- `android/` — Android 프로젝트 (Capacitor 8)
- `android/app/release.keystore`, `android/keystore.properties` — **서명 키 (공개 금지, 잃어버리면 업데이트 설치 불가)**

## 다시 빌드하기
```bash
npm install
npx cap sync android
cd android && ./gradlew assembleRelease
# 결과: android/app/build/outputs/apk/release/app-release.apk
```
필요: Node.js, JDK 21, Android SDK (platform 36). 업데이트 시 `android/app/build.gradle`의 versionCode를 1씩 올리세요.

## 구조 (v1.1)
- `android/app/src/main/java/com/aimeeting/recorder/RecorderService.java` — 화면이 꺼져도 동작하는 녹음 서비스 (마이크 → m4a 저장 + Gemini 전사/노트 → 종료 후 회의록)
- `Gemini.java` — Gemini API 호출, `AacWriter.java` — m4a 인코딩, `MeetingRecorderPlugin.java` — 화면(JS)과 서비스 연결
- 진행 상태는 휴대폰 내부 `files/meetings/<id>/state.json`에 저장되어, 앱이 꺼져 있어도 다시 열면 결과를 불러옵니다.

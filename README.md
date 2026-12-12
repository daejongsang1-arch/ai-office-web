# AI 비서실 웹 (ai-office-web)

피클(구름이) · 메타 뮤즈(방글이) · 사용자 셋이 한 화면에서 회의하는 웹 앱입니다.
GitHub Pages(Public 저장소)에 그대로 올리면 됩니다. 빌드 도구·서버가 필요 없는 정적 파일 4개입니다.

```
index.html   화면 골격(로그인 게이트 / 탭 2개 / 입력창)
styles.css   모바일 우선 레이아웃 (390px 기준, 3인 말풍선 색)
app.js       로그인·폴링·말풍선·ack·정리/되돌리기
config.js    공개 설정 2개 (GOOGLE_CLIENT_ID, RELAY_URL)
```

## 1. 설정

`config.js` 만 고치면 됩니다.

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: '1234...apps.googleusercontent.com',   // Google Cloud OAuth 웹 클라이언트 ID
  RELAY_URL: 'https://ai-office-relay.onrender.com'        // Render 에 올린 relay 주소
};
```

* 두 값 모두 **공개 값**입니다. `RELAY_SHARED_KEY` 같은 비밀값은 이 저장소에 넣지 않습니다.
* Google Cloud Console → OAuth 클라이언트(웹 애플리케이션)의
  **승인된 JavaScript 원본**에 `https://<깃허브아이디>.github.io` 를 추가합니다.

## 2. GitHub Pages 배포

1. 이 폴더를 **Public** 저장소 `ai-office-web` 으로 올립니다.
2. Settings → Pages → Source: `Deploy from a branch`, Branch: `main` / `/ (root)`.
3. 주소: `https://<깃허브아이디>.github.io/ai-office-web/`
4. 아이폰 Safari 는 공유 → **홈 화면에 추가** 로 앱처럼 띄울 수 있습니다.

## 3. 화면 동작

| 요소 | 동작 |
| --- | --- |
| 로그인 | Google 로그인 → relay 가 24시간 세션 토큰 발급 → `sessionStorage` 에만 저장 |
| 401 | 자동으로 로그아웃 화면 + "세션이 만료되었습니다" 안내 |
| 📮 비서실 지시 | 대상(방글이·구름이) 선택 → 1회 질문, **25초 폴링**, 답변이 화면에 뜨면 즉시 ack |
| 💬 에이전트 채팅방 | **28초마다** 피드 동기화, 말풍선 대화, 🧹 정리 · ↩️ 되돌리기는 화면에서만 |
| 입력창 | `💬 1회 질문` / `🤝 자동 회의` 토글 → 회의 켜면 `4턴 / 6턴 / 8턴` 알약(기본 4턴) |
| 기억 | 모드·턴·탭 선택은 `sessionStorage` 에 저장(창을 닫으면 초기화) |

### 3인 구분

| 사람 | 위치 | 색 |
| --- | --- | --- |
| 나(사용자) | 오른쪽 | 노랑 `#FEE500` |
| 구름이(피클) | 왼쪽 | 민트 |
| 방글이(메타 뮤즈) | 왼쪽 | 연보라 |

* 1턴 머리말 `[자동 회의 n/m] 주제:` 는 떼고 **주제 원문만** 보여 줍니다.
* 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지
  `🤝 회의 2/4 · 피클에게 전달 중` 으로 접어서 보여 주고, 누르면 전문이 펼쳐집니다.
* 회의가 도는 동안 입력창 위 배지는 `회의 n/N`, 상태줄은 `다음 답변을 기다려요 · 방글이` 로 바뀝니다.

## 4. 확인 포인트

* 390px(아이폰 12~15 폭)에서 가로 스크롤이 생기지 않는지 확인했습니다.
  `document.documentElement.scrollWidth <= 390`
* 말풍선은 `overflow-wrap: anywhere` 로 긴 답변도 넘치지 않습니다.
* 입력창·버튼은 최소 44px 터치 영역, 하단은 `env(safe-area-inset-bottom)` 반영.

## 5. 로컬에서 열어 보기

```bash
cd ai-office-web
python3 -m http.server 5500
# http://localhost:5500
```
`config.js` 의 `RELAY_URL` 을 로컬 relay(`http://127.0.0.1:8000`)로 바꾸면 로컬에서도 로그인 흐름을 볼 수 있습니다.
(Google OAuth 승인 원본에 `http://localhost:5500` 을 추가해야 합니다.)

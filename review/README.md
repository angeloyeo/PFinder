# PFinder 운영진 논문 검토

## 로컬에서 한 편 검토하기

저장소 루트에서 Node.js 22.13 이상과 Python 3.12 이상을 사용합니다. 일본은 미리보기의 첫 시험 국가입니다. 실제 검증 대기 DOI를 최대 30건 가져오며, 판정은 로컬에 저장됩니다. 운영 화면의 **Country**에는 PFinder의 지원 국가 중 운영진이 후보를 가져온 국가가 표시됩니다.

```powershell
py -3 -m pip install -r requirements.txt
node review/preview.mjs
```

기본 명령은 로컬 체크포인트와 저장소의 자료를 사용합니다. 저장해 둔 OpenAlex 응답이 있으면 시작할 때 `--works .cache/review/works.json`을 붙여 제목·소속·원문 링크를 함께 표시할 수 있습니다. 해당 파일 경로는 보유한 자료의 경로로 바꾸세요. 사용 확인 판정을 로컬 스냅샷에 반영하려면 해당 논문의 발행일·문서 유형·교육기관 소속을 확인할 수 있는 메타데이터가 필요합니다. 외부 메타데이터 조회를 선택하는 `--lookup-metadata`는 선정된 DOI 최대 30건과 국가를 OpenAlex에 보냅니다. Python 실행 경로는 `REVIEW_PYTHON`으로 지정하며, macOS·Linux에서는 `python3`이 기본값입니다.

공개 홈페이지에서 들어가는 경로까지 보려면 별도 터미널에서 다음 명령을 실행합니다. 이 빌드는 저장된 공개 스냅샷을 읽습니다.

```powershell
py -3 tools/build_pages.py --preview-site .cache/review/public-site --local-review-url http://127.0.0.1:8793/local-login
py -3 -m http.server 8792 --bind 127.0.0.1 --directory .cache/review/public-site
```

1. [로컬 PFinder 홈페이지 하단](http://127.0.0.1:8792/#staff-review)에서 **Staff review**를 누르고 검토 서버 터미널에 표시된 일회용 코드를 입력합니다. [로컬 로그인](http://127.0.0.1:8793/local-login)으로 바로 들어갈 수도 있습니다. 같은 브라우저에서는 8시간 동안 세션을 사용합니다. 새 브라우저나 서버를 재시작한 뒤에는 가장 최근 코드를 입력합니다.
2. **Review queue**에서 **Country → Japan**, **Decision status → Awaiting review**를 선택하고 후보 한 편을 엽니다. **Full text and verification sources** 또는 보충자료 링크에서 MATLAB이나 Simulink가 실제 연구에 쓰였는지 확인합니다. 원문 링크가 비어 있으면 논문 제목 아래의 DOI를 열어 출판사가 제공하는 자료를 확인합니다.
3. **Confirmed use**를 선택하면 확인한 제품, 근거 문장, 출처 링크를 입력합니다. 단순 언급이면 **Mention only or no evidence of use**, 자료에 접근할 수 없거나 사용 여부가 불분명하면 **Defer decision**을 선택합니다. **Save and review next**가 다음 논문을 엽니다.
4. **Save and review next**로 판정을 저장하면 반영도 함께 예약됩니다. 미리보기에서는 같은 공개 적격 검사와 CSV 저장 코드를 거쳐 로컬 결과를 표시합니다. 실패한 논문은 **Decision status**로 찾아 판정을 수정하거나 **Retry update**를 누를 수 있습니다.
5. **Review queue**에서 판정 상태로 찾아 **Decision history**를 엽니다. 정정하면 이전 버전과 작성자·시각·근거가 남습니다. 반영 요청을 처리하는 중에는 그 버전이 잠기고 완료 또는 실패 후 다시 수정할 수 있습니다. 정정한 판정도 저장과 함께 반영을 예약합니다. 이미 수동으로 공개한 논문을 보류하거나 제외하면 수동 공개 건을 회수합니다.

미리보기는 `127.0.0.1`에만 바인딩합니다. `.cache/review/desktop/review.sqlite`에 판정과 이력을, `.cache/review/desktop/snapshot/`에 시험용 CSV와 체크포인트를 저장합니다. 같은 인스턴스를 다시 시작하면 이력이 유지됩니다. 새 시험 공간은 예를 들어 `--instance trial2 --port 8795`로 만듭니다. 터미널에서 실행한 서버는 Ctrl+C로 종료합니다.

## 후보 준비와 공개 경로

- `review.prepare`는 국가별 월간 체크포인트와 일일 대기열에서 공개·제외 DOI 및 반영한 수동 판정을 걸러냅니다. 자동 검증이 결론을 내리지 못했고 사람이 확인할 원문·보충자료가 있는 후보를 먼저 보여줍니다. 상세 결과가 없으면 `verification_attempts`의 실제 시도 이력과 제품명 문장·색인, 원문 링크, 공개 캡슐을 조합해 정렬합니다. 검토 자료 맨 위에 표시되는 선별 단서에서 해당 DOI가 앞에 나온 이유를 확인할 수 있습니다. 월별 재시도 예약 시각만 있는 후보에는 검증 실패 사유를 붙이지 않습니다.
- 일일 수집 진행 파일이 있으면 그 파일의 최신 대기열을 사용합니다. 기본 위치는 `COLLECT_PROGRESS_FILE` 또는 `.cache/collection-progress.json`입니다. 따로 보관한 파일은 후보 준비 명령이나 미리보기 실행 명령에 `--progress 파일경로`를 붙여 지정합니다.
- 국가별로 준비한 최대 30건만 비공개 D1에 가져옵니다. 브라우저는 정렬 인덱스와 커서를 사용해 한 번에 8건을 조회합니다. `--works`에는 저장된 OpenAlex 자료를, `--reports`에는 저장된 검증기의 `stage=verification` JSONL이나 DOI별 문장·보류 사유·출처 링크를 담은 JSON을 지정할 수 있습니다. 미리보기와 후보 준비 명령 모두 `--reports`를 받습니다.
- 판정을 저장하면 운영진이 즉시 같은 DOI의 이력을 볼 수 있습니다. 저장한 판정 버전은 같은 트랜잭션에서 반영 대기열에 들어갑니다. 운영에서는 Pages 워크플로가 논문 유형·발행일·교육기관 소속·필수 근거를 확인하고, 수집기와 같은 `verified_row` 및 `SnapshotStore`를 통해 기존 DOI별 태그 교정과 CSV 검증을 적용합니다. 다른 경로가 그사이 DOI를 공개했으면 해당 논문을 보존하고 실패 사유를 표시합니다.
- 스냅샷의 수동 판정 제어 정보에는 정규 DOI의 해시, 적용 버전, 상태와 수동 공개 여부가 들어갑니다. 백필·재수집·오래된 수집 결과 병합 시 이 정보를 확인합니다. 보류 DOI는 검증 대기열에 남고 운영진 화면의 **Deferred**에서 다시 열 수 있습니다. 원 문장과 출처는 확인 논문에만 공개하며, 운영진 메모와 이력은 비공개 DB에 보관합니다.
- 공개 Pages 빌드는 공개 논문과 허용된 수집 통계만 내보냅니다. 기존 공개 Git 저장소에는 원래의 자동 수집 체크포인트가 있습니다. 비공개 화면의 선별 목록, 준비 SQL, D1 사본, 메모, 인증 정보는 커밋하거나 Actions 아티팩트에 올리지 않습니다.
- **Publication metadata**에서 확인한 MATLAB 릴리스를 `R2023a, R2024b`처럼 입력합니다. 사용 확인 판정이 공개되면 입력한 릴리스가 근거 문장에서 감지된 릴리스와 함께 공개 검색 필터에 표시됩니다.
- Pages에서 처음 공개된 확인 판정마다 Staff Review 후보를 한 건 보충합니다. 백필 보류 사유가 기록된 미공개 DOI 가운데 검토 자료가 있는 후보를 우선합니다. 기존 후보와 판정 이력에 있는 DOI는 제외하고, 보충할 후보가 부족하면 다음 실행에서 다시 시도합니다.

## 미리보기 확인 후 운영 배포

아래 명령은 운영자가 대상 계정과 호스트를 정한 뒤 실행합니다. 공개 검색 D1과 검토 D1은 각각 별도의 데이터베이스입니다.

1. Cloudflare 계정에서 Zero Trust를 활성화합니다. 처음 설정할 때 `review/wrangler.jsonc`를 같은 디렉터리의 `review/wrangler.production.jsonc`로 복사합니다. `REVIEW_DB`에는 기존 비공개 `pfinder-review` D1의 ID를 입력합니다. 새 DB가 필요하면 먼저 다음 명령으로 만들고 출력된 ID를 사용합니다.

   ```powershell
   npm ci --prefix rss
   $wrangler = './rss/node_modules/.bin/wrangler.cmd'
   # 비공개 검토 DB를 처음 만드는 경우
   & $wrangler d1 create pfinder-review
   ```

   운영 설정 파일에 DB ID를 입력한 뒤 마이그레이션을 적용하고 Worker를 등록합니다. 이 첫 배포에서는 `workers_dev: false`, `preview_urls: false`를 유지하고 `routes`를 비워 둡니다. 그러면 공개 주소를 열기 전에 대시보드에서 해당 Worker의 Access를 설정할 수 있습니다.

   ```powershell
   & $wrangler d1 migrations apply pfinder-review --remote --config review/wrangler.production.jsonc
   & $wrangler deploy --config review/wrangler.production.jsonc
   ```

2. Cloudflare 대시보드에서 **Workers & Pages → pfinder-review → Access → Protect this Worker behind Access**를 엽니다. **All traffic**을 선택하고 **Authentication policy**에서 승인할 이메일 또는 IdP 그룹을 지정한 **Allow** 정책을 선택한 뒤 **Apply Access**를 누릅니다. Zero Trust의 해당 Access 앱에서 로그인 공급자(조직 IdP 또는 이메일 일회용 PIN)와 허용 대상을 확인합니다. 팀 도메인(예: `team.cloudflareaccess.com`, 프로토콜 제외)을 `vars.ACCESS_TEAM_DOMAIN`에, 이 앱의 **Application Audience (AUD)** 값을 `vars.ACCESS_AUD`에 입력합니다. [Cloudflare의 Worker별 Access 설정 안내](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#protect-one-worker)

   **Access 탭이 보이지 않을 때**는 **Settings → Domains & Routes**에서 운영용 `workers.dev` 행 오른쪽의 **…**를 엽니다. **Cloudflare Access** 또는 **Enable Cloudflare Access**가 보이면 켠 뒤 **Manage Cloudflare Access**로 들어갑니다. 해당 호스트의 **Allow** 정책에서 **Include → Emails**로 운영진 이메일을 지정합니다. 이 메뉴도 없으면 같은 계정의 **Zero Trust**를 열어 팀 초기 설정이 끝났는지, 대시보드 사용자에게 Workers와 Access 앱 관리 권한이 모두 있는지 확인합니다. [Cloudflare의 메뉴 스크린샷](https://developers.cloudflare.com/changelog/post/2025-10-03-one-click-access-for-workers/) · [Zero Trust 초기 설정](https://developers.cloudflare.com/cloudflare-one/setup/)

3. Access에서 승인한 운영진 이메일을 `review_members`에도 등록합니다. 아래 예시 주소는 실제 허용할 주소로 바꾸세요. 최신 `main`에서 검토할 국가 코드를 지정해 후보를 준비하고 같은 비공개 D1에 가져옵니다. 운영할 국가마다 이 과정을 반복하면 **Country**에서 선택할 수 있습니다.

   ```powershell
   & $wrangler d1 execute pfinder-review --remote --config review/wrangler.production.jsonc --command "INSERT OR IGNORE INTO review_members(email) VALUES ('reviewer@example.org')"
   $reviewCountry = (Read-Host '검토할 국가의 두 글자 코드').Trim().ToUpperInvariant()
   py -3 -m review.prepare --country $reviewCountry --limit 30 --output .cache/review/candidates.sql
   if ($LASTEXITCODE -eq 0) {
       & $wrangler d1 execute pfinder-review --remote --config review/wrangler.production.jsonc --file .cache/review/candidates.sql
   }
   ```

4. Access 앱이 운영 트래픽을 보호하는지 확인합니다. Worker 단위로 설정했다면 **All traffic**이 선택되어 있어야 합니다. 호스트 단위로 설정했다면 앱에 운영용 `workers.dev` 주소 전체와 운영진 정책이 표시되어야 합니다. 이제 운영 설정 파일에서 `workers_dev`를 `true`로 바꾸고 `preview_urls`는 `false`로 유지한 뒤 `& $wrangler deploy --config review/wrangler.production.jsonc`를 실행합니다. Worker 대시보드의 실제 호스트로 `https://pfinder-review.<계정-하위도메인>.workers.dev/review/`를 엽니다. 로그인 전에는 Access가 인증을 요구하고, 승인된 운영진은 화면을 볼 수 있습니다. 화면과 `/review/api/session`은 매 요청마다 Access 서명·팀·AUD·유효기간과 D1 명단을 확인합니다. 검증이 끝나면 이 운영 URL을 GitHub 저장소 **Settings → Secrets and variables → Actions → Variables**의 `PFINDER_REVIEW_URL`에 설정하고 Pages를 빌드합니다. 공개 홈페이지 하단의 **Staff review**가 이 URL로 연결됩니다.

   자체 도메인을 사용할 때는 Cloudflare Zero Trust **Access → Applications**에서 해당 호스트 전체를 보호하는 Self-hosted 앱과 허용 정책을 구성합니다. 그 앱의 AUD를 사용하고 `routes`에 `[{"pattern":"review.example.org","custom_domain":true}]`처럼 실제 호스트를 지정합니다. 이 경우에는 `workers_dev`를 `false`로 유지하고 자체 도메인의 `/review/`를 `PFINDER_REVIEW_URL`로 사용합니다.

5. GitHub Actions 변수 `CLOUDFLARE_ACCOUNT_ID`, `PFINDER_REVIEW_DATABASE_ID`와 Secret `PFINDER_REVIEW_D1_TOKEN`을 설정합니다. 토큰은 해당 계정의 D1 읽기·쓰기(**D1 Edit**)에 사용합니다. Cloudflare가 제공하는 계정 범위를 최소화하고, Worker 배포나 DNS 편집 권한은 부여하지 않습니다.
6. GitHub Actions의 **Refresh papers and publish Pages**를 `main`에서 `apply_reviews=true`, `refresh_data=false`로 실행하면 조회 시점에 대기 중인 반영 요청을 모두 처리합니다. 이후 해당 워크플로가 실행될 때마다 처리하려면 저장소 변수 `PFINDER_APPLY_REVIEWS=true`를 설정합니다. 스냅샷 푸시 뒤 게시에 실패한 경우 같은 워크플로를 다시 실행합니다. 기존 버전을 재사용하고 Pages의 리비전과 CSV 해시를 확인한 뒤 반영 완료로 기록합니다.
7. 공개 검색 D1을 사용하는 배포에는 이번 버전의 `d1/worker.mjs`도 반영합니다(`& $wrangler deploy --config d1/wrangler.jsonc`). 기존 **Synchronize D1** 워크플로가 같은 공개 스냅샷을 동기화합니다. 수동으로 공개한 뒤 회수한 DOI만 삭제 대상으로 보내며, 검색·관계 인덱스와 동기화 커서를 함께 갱신합니다. 수동 검토용 테이블은 공개 검색 D1 마이그레이션에 포함되지 않습니다.

### 운영진 추가와 회수

추가할 때는 Access 허용 정책에 사용자 또는 그룹을 등록하고, 위 `INSERT`로 같은 이메일을 `review_members`에 넣습니다. 회수할 때는 먼저 아래 명령으로 명단에서 삭제한 뒤 Access 정책이나 IdP 그룹에서도 제거하고 Access 세션을 철회합니다. 이메일 조회는 대소문자를 구분하지 않습니다. 이미 로그인한 사용자도 다음 화면·API 요청부터 명단 확인을 다시 받습니다. 퇴임자의 기존 판정 기록은 보존됩니다.

```powershell
& $wrangler d1 execute pfinder-review --remote --config review/wrangler.production.jsonc --command "DELETE FROM review_members WHERE email='reviewer@example.org'"
```

### 로컬 검증 명령

```powershell
node --test review/test/*.test.mjs d1/test/*.test.mjs
py -3 -m unittest discover -s tests -p test_review_prepare.py -v
py -3 -m unittest discover -s tests -p test_apply_reviews.py -v
py -3 -m unittest discover -s tests -p test_d1_sync.py -v
```

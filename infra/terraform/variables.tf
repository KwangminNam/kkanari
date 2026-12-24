variable "name" {
  description = "리소스 이름 앞에 붙는 앱 이름. 예: shop → shop-canary-viewer-request"
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$", var.name))
    error_message = "name은 영문·숫자·-·_ 40자 이내여야 한다."
  }
}

variable "bucket_name" {
  description = "사이트 버킷 이름(사내 배포가 루트에 올리는 그 버킷). IAM 정책·역할을 만들 때만 필요하다. ARN이 아니라 이름을 받는 이유: 같은 apply에서 만드는 버킷의 ARN은 plan 때 정해지지 않아 count를 계산할 수 없다."
  type        = string
  default     = null
}

variable "prefix" {
  description = "버킷 안의 도구 폴더 이름. 카나리 릴리스가 <prefix>/<id>/에 올라간다. 슬래시 없는 한 칸짜리 이름. kkanari.config.ts의 provider.prefix와 같아야 한다."
  type        = string
  default     = "_kk"

  validation {
    condition     = can(regex("^[A-Za-z0-9_-]+$", var.prefix))
    error_message = "prefix는 영문·숫자·-·_만 쓴 한 칸짜리 이름이어야 한다. 슬래시는 쓸 수 없다(엣지 함수가 내부 파일을 막지 못한다)."
  }
}

variable "kvs_key" {
  description = "KVS 키 이름. kkanari.config.ts의 provider.key와 같아야 한다."
  type        = string
  default     = "state"

  validation {
    condition     = can(regex("^[A-Za-z0-9_-]+$", var.kvs_key))
    error_message = "kvs_key는 영문·숫자·-·_만 쓴다. 점은 쓸 수 없다(진행 상태를 '<키>.run'에 적어서 다른 앱의 키와 겹칠 수 있다)."
  }
}

variable "app" {
  description = "앱 이름. kkanari.config.ts의 app과 같아야 한다. 생략하면 name을 쓴다."
  type        = string
  default     = null
}

variable "public_status" {
  description = "/<prefix>/_canary/now로 지금 상태(카나리 ID, 비율, 만료, 대상 이름)를 공개할지. kkanari.config.ts의 provider.publicStatus와 같아야 한다."
  type        = bool
  default     = true
}

variable "page_patterns" {
  description = "확장자가 있어도 화면으로 볼 주소 glob. '/'로 시작한다."
  type        = list(string)
  default     = []
}

variable "files" {
  description = <<-EOT
    고정 주소의 파일을 나눌 때만 쓴다 (kkanari.config.ts의 routing.mode = 'files', routing.files와 같아야 한다. doctor가 비교한다).
    적으면 화면(HTML)은 건드리지 않고 이 주소들만 비율로 나눈다. 남의 사이트가 <script src>로 불러 가는 SDK에 쓴다.
    예: ["/v1/payment.js"]
  EOT
  type        = list(string)
  default     = []

  validation {
    condition     = length(var.files) <= 10 && alltrue([for f in var.files : can(regex("^/[A-Za-z0-9._~/-]+$", f)) && !endswith(f, "/")])
    error_message = "files는 '/v1/payment.js'처럼 '/'로 시작하는 정확한 주소 10개까지다."
  }
}

variable "fast_rollback" {
  description = <<-EOT
    빠른 롤백을 켠다 (kkanari.config.ts의 rollback.fast = true와 함께). 기본은 꺼짐이다.
    켜면 제어 정책(control_policy_json)에 권한 하나가 더해진다: 카나리 폴더의 index.html을 버킷 루트의 index.html로 덮어쓰기.
    할 수 있는 것: `<prefix>/<릴리스>/index.html`을 지금 운영 중인 index.html의 내용으로 바꾸기.
    할 수 없는 것: 운영 중인 파일(버킷 루트) 바꾸기, 다른 내용 올리기, 메타데이터(Content-Type 등) 바꾸기, 지우기.
    꺼 두면 롤백은 KVS가 엣지에 퍼지는 대로(약 45초) 된다. 화면을 나누는 설치(files가 비어 있을 때)에만 쓴다.
  EOT
  type        = bool
  default     = false
}

variable "always_stable" {
  description = "항상 버킷 루트에서 주는 주소 glob."
  type        = list(string)
  default     = ["/robots.txt", "/sitemap*.xml", "/.well-known/**"]
}

variable "cookie_name" {
  description = "방문자 쿠키 이름. 강제 지정 쿠키는 <이름>_pin."
  type        = string
  default     = "__cv"

  validation {
    condition     = can(regex("^[A-Za-z0-9_-]{1,32}$", var.cookie_name))
    error_message = "cookie_name은 영문·숫자·-·_ 32자 이내여야 한다."
  }
}

variable "cookie_max_age_days" {
  description = "방문자 쿠키 유지 기간(일)."
  type        = number
  default     = 30

  validation {
    condition     = var.cookie_max_age_days >= 1 && var.cookie_max_age_days <= 400 && floor(var.cookie_max_age_days) == var.cookie_max_age_days
    error_message = "cookie_max_age_days는 1~400 사이의 정수여야 한다."
  }
}

variable "stable_user_agents" {
  description = "항상 stable로 보낼 User-Agent 부분 문자열. 소문자로 바꿔 넣는다. []면 끈다."
  type        = list(string)
  default = [
    "googlebot",
    "bingbot",
    "yeti",
    "daumoa",
    "duckduckbot",
    "baiduspider",
    "yandex",
    "facebookexternalhit",
    "twitterbot",
    "slackbot",
    "kakaotalk-scrap",
    "linkedinbot",
    "google-inspectiontool",
    "applebot",
    "gptbot",
    "telegrambot",
  ]
}

variable "github_oidc" {
  description = "주면 GitHub Actions OIDC로 받는 배포·제어 역할을 만든다. bucket_name이 함께 있어야 한다. oidc_provider_arn이 null이면 계정에 이미 있는 공급자를 찾아 쓴다."
  type = object({
    repository        = string
    deploy_ref        = optional(string, "refs/heads/main")
    oidc_provider_arn = optional(string)
  })
  default = null

  validation {
    condition     = var.github_oidc == null || can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_oidc.repository))
    error_message = "github_oidc.repository는 \"org/repo\" 형태여야 한다."
  }
}

variable "segments" {
  description = <<-EOT
    대상 지정 배포(링 배포)의 대상 정의. kkanari.config.ts의 segments와 같아야 한다 (doctor가 비교한다).
    이름 → { ip = ["203.0.113.0/24"], userAgent = "MyApp/[0-5]\\.", header = { name = "x-qa", value = "1" }, cookie = { name = "qa", value = "1" } }
    조건 중 하나라도 맞으면 그 대상이다. 접근 제어가 아니다(헤더·쿠키는 누구나 붙일 수 있다).
  EOT
  type        = any
  default     = {}
}


variable "scheduler" {
  description = <<-EOT
    자동 진행을 돌리는 스케줄러(EventBridge Scheduler + Lambda). 켜면 Lambda, 스케줄, SNS 주제, CloudWatch 알람 두 개를 만든다.
    - site_url: 사이트 주소(https://shop.example.com). Lambda가 카나리가 없을 때 KVS API를 부르지 않게 한다.
      KVS API는 1,000번에 1달러라서, 이것이 없으면 카나리가 없어도 한 달 약 43달러가 든다(allow_kvs_polling으로만 켤 수 있다)
    - email: 알림과 알람을 받을 주소. 구독 확인 메일의 링크를 눌러야 온다
    - metrics: 지표 연결. kkanari.config.ts의 guard.provider와 같은 모양이다. custom은 쓸 수 없다
    - secrets: 비밀값이 든 SSM 파라미터의 이름. { 환경변수 이름 = 파라미터 이름 }. 값은 받지 않는다(상태 파일에 남는다)
  EOT
  type = object({
    enabled            = optional(bool, false)
    site_url           = optional(string)
    email              = optional(string)
    interval_minutes   = optional(number, 1)
    metrics            = optional(any)
    secrets            = optional(map(string), {})
    log_retention_days = optional(number, 14)
    allow_kvs_polling  = optional(bool, false)
  })
  default = {}

  validation {
    condition     = var.scheduler.interval_minutes >= 1 && floor(var.scheduler.interval_minutes) == var.scheduler.interval_minutes
    error_message = "scheduler.interval_minutes는 1 이상의 정수여야 한다."
  }
  validation {
    condition     = var.scheduler.site_url == null || can(regex("^https://[^/\\s?#]+$", var.scheduler.site_url))
    error_message = "scheduler.site_url은 'https://shop.example.com'처럼 경로 없이 적는다."
  }
}

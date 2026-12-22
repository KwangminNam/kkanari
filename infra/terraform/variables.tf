variable "name" {
  description = "리소스 이름 앞에 붙는 앱 이름. 예: shop → shop-canary-viewer-request"
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$", var.name))
    error_message = "name은 영문·숫자·-·_ 40자 이내여야 한다."
  }
}

variable "bucket_name" {
  description = "릴리스를 올리는 S3 버킷 이름. IAM 정책·역할을 만들 때만 필요하다. ARN이 아니라 이름을 받는 이유: 같은 apply에서 만드는 버킷의 ARN은 plan 때 정해지지 않아 count를 계산할 수 없다."
  type        = string
  default     = null
}

variable "prefix" {
  description = "버킷 안의 릴리스 폴더 접두어. 앞뒤 슬래시 없이. kkanari.config.ts의 provider.prefix와 같아야 한다."
  type        = string
  default     = "releases"

  validation {
    condition     = can(regex("^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$", var.prefix))
    error_message = "prefix는 앞뒤 슬래시 없이 영문·숫자·-·_ 구간으로 적는다."
  }
}

variable "kvs_key" {
  description = "KVS 키 이름. kkanari.config.ts의 provider.key와 같아야 한다."
  type        = string
  default     = "state"
}

variable "routing_mode" {
  description = "spa: 확장자 없는 경로는 모두 index.html. static: Next.js static export처럼 경로마다 HTML 파일이 있다."
  type        = string
  default     = "spa"

  validation {
    condition     = contains(["spa", "static"], var.routing_mode)
    error_message = "routing_mode는 \"spa\" 또는 \"static\"이어야 한다."
  }
}

variable "trailing_slash" {
  description = "static 모드에서 /products를 /products/index.html로 볼지 (Next.js의 trailingSlash)."
  type        = bool
  default     = false
}

variable "page_patterns" {
  description = "확장자가 있어도 페이지로 볼 경로 glob. '/'로 시작한다."
  type        = list(string)
  default     = []
}

variable "always_stable" {
  description = "항상 stable에서 주는 경로 glob."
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


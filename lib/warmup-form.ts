/** 同一邮箱表单的两项设置必须一起提交，不能混用服务器上的旧值。 */
export function warmupFormValues(id: string, form: FormData) {
  return { action: "smtp.warmup", id, skipWarmup: form.has("skipWarmup"), overrideDailyLimit: Number(form.get("overrideDailyLimit")) };
}

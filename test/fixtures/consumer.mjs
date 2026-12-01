export function apply(ctx) {
  const consumer = ctx.fiber.entry.options.id
  ctx.inject(['azureAuth'], scope => {
    scope.effect(() => {
      const service = scope.azureAuth
      service.work(consumer)
      const timer = setInterval(() => service.work(consumer), 100)
      return () => {
        clearInterval(timer)
        service.stopped(consumer)
      }
    })
  })
}

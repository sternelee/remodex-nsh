// Node ESM resolve hook: nsh allows extensionless relative imports ("../core/encoding"),
// Node does not. Append ".ts" when the bare specifier fails to resolve.
export async function resolve(specifier, context, next) {
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    try {
      return await next(specifier, context);
    } catch (error) {
      if (specifier.endsWith(".ts") || specifier.endsWith(".mjs") || specifier.endsWith(".js")) throw error;
      return next(`${specifier}.ts`, context);
    }
  }
  return next(specifier, context);
}

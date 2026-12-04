/**
 * Test-host policy configuration.
 *
 * v0.8.1 ships the knowledge lists EMPTY (domain config belongs to the host,
 * like permissions in OpenCode/Claude Code). These tests act as a host: they
 * inject the vocabulary the library used to burn in, so the mechanism keeps
 * working while the knowledge stays out of `src/`.
 */
export const HOST_POLICY = Object.freeze({
	namedSites: Object.freeze([
		"github", "gitlab", "bitbucket", "linkedin", "youtube", "twitter", "x.com",
		"facebook", "instagram", "tiktok", "stackoverflow", "stackexchange",
		"wikipedia", "reddit", "npm",
	]),
	webIntentTerms: Object.freeze([
		"altitud", "altura", "parque", "clima", "tiempo", "precios?", "distancia",
		"poblaci[oó]n", "capital", "pa[ií]s", "monumento", "historia", "horario",
		"ubicaci[oó]n", "coordenadas", "repositorios?", "perfil", "seguidores",
		"datos\\s*p[uú]blicos", "presidente", "alcalde", "gobernador", "governor",
		"campe[oó]n", "ganador", "altitude", "height", "park", "climate",
		"weather", "prices?", "distance", "population", "country", "monument",
		"history", "schedule", "location", "coordinates", "repos?", "profile",
		"followers", "public\\s*data",
	]),
	fileDescriptors: Object.freeze([
		"vista", "aerea", "imagen", "image", "foto", "fotos", "video", "webp",
		"jpg", "jpeg", "png", "pdf", "primero", "plano", "centro", "ciudad",
		"calle", "street", "msg", "turn", "usuario", "bot", "resumen", "memoria",
	]),
	genericCapitalized: Object.freeze([
		"internet", "web", "google", "youtube", "facebook", "instagram", "twitter",
		"telegram", "whatsapp", "wikipedia", "reddit", "github", "gitlab", "linkedin",
		"pdf", "json", "txt", "csv", "excel", "word", "usb", "led", "wifi", "cpu",
		"gpu", "arduino", "raspberry", "linux", "windows", "mac",
	]),
});

export const TECH_PRODUCTS = Object.freeze([
	"google", "gmail", "calendar", "calendario", "drive", "oauth", "openid",
	"microsoft", "github", "gitlab", "facebook", "instagram", "twitter",
	"node(?:\\.?js|\\s+js)?", "javascript", "typescript", "python", "php", "java",
	"spring", "django", "laravel", "react", "angular", "vue", "api", "sdk", "rest",
	"graphql", "npm", "pip", "composer", "librer[ií]a", "paquete", "servicio",
	"token", "credenciales", "correo",
]);

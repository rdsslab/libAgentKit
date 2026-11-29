function isValidEmail(email) {
  // Expresión regular para validar un email básico
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  // Comprueba si el email coincide con la expresión regular
  return emailRegex.test(email);
}
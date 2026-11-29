document.addEventListener('DOMContentLoaded', function() {
  const form = document.querySelector('form');
  const input = document.querySelector('input');
  const button = document.querySelector('button');

  form.addEventListener('submit', function(e) {
    e.preventDefault();
    const email = input.value.trim();
    if (!email) {
      alert('Por favor, introduzca un correo electrónico válido.');
      return;
    }
    const pattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!pattern.test(email)) {
      alert('El correo electrónico no es válido.');
      return;
    }
    alert('Correo electrónico válido. ¡Enviar!');
  });

  button.addEventListener('click', function() {
    alert('Botón activado.');
  });
});
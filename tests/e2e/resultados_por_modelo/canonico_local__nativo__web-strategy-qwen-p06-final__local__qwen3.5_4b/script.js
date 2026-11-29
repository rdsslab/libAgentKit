document.addEventListener('DOMContentLoaded', () => {
  // Elementos del DOM
  const form = document.getElementById('contactForm');
  const nameInput = document.getElementById('name');
  const emailInput = document.getElementById('email');
  const phoneInput = document.getElementById('phone');
  const messageTextarea = document.getElementById('message');

  // Validación de campos requeridos y tipos básicos
  function validateBasicFields() {
    if (!nameInput.value.trim()) return false;
    if (!emailInput.value.includes('@')) return false;
    if (form.phoneInput && !phoneInput.value) return false;
    return true;
  }

  // Manejo del evento de envío del formulario
  form.addEventListener('submit', async function(e) {
    e.preventDefault();

    const isValid = validateBasicFields();

    if (!isValid) {
      alert('Por favor, completa todos los campos requeridos correctamente.');
      return;
    }

    // Simulación de proceso de envío (AJAX/Fetch)
    try {
      await new Promise(resolve => setTimeout(resolve, 1500)); // Retardo simulado
      
      const formData = new FormData(form);
      
      console.log('Datos del formulario:', Object.fromEntries(formData.entries()));

      alert('¡Gracias! Hemos recibido tus datos. Nos pondremos en contacto pronto.');
      
      form.reset(); // Limpiar el formulario
    } catch (error) {
      console.error('Error al enviar:', error);
      alert('Hubo un problema al procesar tu solicitud por ahora, inténtalo de nuevo más tarde.');
    }
  });

  // Validación en tiempo real para email y teléfono
  const validateEmail = () => {
    if (emailInput.value) {
      emailInput.classList.add('valid');
      nameInput.setAttribute('aria-invalid', 'false');
    } else {
      emailInput.classList.remove('valid');
    }
  };

  // Validación visual para el nombre y teléfono al escribir
  const validateNamePhone = () => {
    if (nameInput.value.trim()) {
      nameInput.setAttribute('aria-invalid', 'false');
      phoneInput?.setAttribute('aria-invalid', 'false');
    } else {
      nameInput.setAttribute('aria-invalid', 'true');
      phoneInput?.setAttribute('aria-invalid', 'true');
    }
  };

  // Event Listeners para validación en tiempo real
  [nameInput, emailInput].forEach(input => input.addEventListener('input', validateNamePhone));
  
  if (phoneInput) {
    phoneInput.addEventListener('focus', () => nameInput.setAttribute('aria-invalid', 'false'));
    phoneInput.addEventListener('blur', validateNamePhone);
  }

});
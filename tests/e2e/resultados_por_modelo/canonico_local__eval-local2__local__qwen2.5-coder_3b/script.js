document.addEventListener('DOMContentLoaded', () => {
    const contactForm = document.getElementById('contactForm');

    contactForm.addEventListener('submit', (event) => {
        event.preventDefault();

        const nombre = document.getElementById('nombre').value;
        const email = document.getElementById('email').value;
        const telefono = document.getElementById('telefono').value;
        const mensaje = document.getElementById('mensaje').value;

        if (nombre && email && telefono && mensaje) {
            alert('¡Mensaje enviado con éxito!');
            contactForm.reset();
        } else {
            alert('Por favor, complete todos los campos.');
        }
    });
});
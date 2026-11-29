document.addEventListener('DOMContentLoaded', () => {
    const contactForm = document.getElementById('contactForm');
    const submitBtn = document.getElementById('submitBtn');

    // Validación del formulario
    contactForm.addEventListener('submit', (e) => {
        e.preventDefault();

        const nombre = document.getElementById('nombre').value.trim();
        const telefono = document.getElementById('telefono').value.trim();
        const email = document.getElementById('email').value.trim();

        if (!nombre || !telefono || !email) {
            alert('Por favor, complete todos los campos del formulario.');
            return;
        }

        // Enviar el formulario (simulando una petición)
        fetch('https://example.com/submit', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: `nombre=${nombre}&telefono=${telefono}&email=${email}`
        })
        .then(response => response.json())
        .then(data => {
            alert('Formulario enviado exitosamente: ' + data);
        })
        .catch(error => {
            alert('Error al enviar el formulario: ' + error.message);
        });
    });

    submitBtn.addEventListener('click', () => {
        contactForm.submit();
    });
});
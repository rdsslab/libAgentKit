function validarContraseña() {
            const email = document.getElementById('email').value;
            const password = document.getElementById('password').value;

            if (!email) {
                alert('El correo electrónico es required');
                return;
            }

            if (!password) {
                alert('La contraseña es required');
                return;
            }

            // Validación de correo electrónico
            const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
            if (!emailRegex.test(email)) {
                alert('El correo electrónico no está correctamente formatado');
                return;
            }

            // Validación de contraseña
            const passwordRegex = /^[A-Z][A-Z][0-9]{0,2}/i;
            if (!passwordRegex.test(password)) {
                alert('La contraseña no es sufficientemente longe');
                return;
            }

            // Validación de longitud de contraseña
            const passwordLength = password.length;
            if (passwordLength < 6) {
                alert('La contraseña debe tener al menos 6 caracteres');
                return;
            }

            // Validación de caracteres uppercase
            if (!/^[A-Z][A-Z][0-9]{0,2}$/.test(password)) {
                alert('La contraseña debe tener al menos un caractérfico uppercase');
                return;
            }

            // Validación de caracteres lower case
            if (!/[a-z]/i.test(password)) {
                alert('La contraseña debe tener al menos un caractérfico lowercase');
                return;
            }

            // Validación de caracteres numericos
            if (!/[0-9]/i.test(password)) {
                alert('La contraseña debe tener al menos un caractérfico numerical');
                return;
            }

            // Validación de caracteres punctuación
            if (!/[!@#$%^&*()_+{}|\\|/:=?;~]/i.test(password)) {
                alert('La contraseña debe tener al menos un caractérfico punctuación');
                return;
            }

            // Validación de caracteres de texto
            if (!/[a-zA-Z0-9_-@#$%^&*()_+{}|\\|/:=?;~]/i.test(password)) {
                alert('La contraseña debe tener al menos un caractérfico de texto');
                return;
            }

            // Validación de caracteres de texto uppercase
            if (!/[A-Z]/i.test(password)) {
                alert('La contraseña debe tener al menos un caractérfico uppercase');
                return;
            }

            // Validación de caracteres de texto lowercase
            if (!/[a-z]/i.test(password)) {
                alert('La contraseña debe tener al menos un caractérfico lowercase');
                return;
            }

            // Validación de caracteres de texto numerical
            if (!/[0-9]/i.test(password)) {
                alert('La contraseña debe tener al menos un caractérfico numerical');
                return;
            }

            // Validación de caracteres de texto punctuación
            if (!/[!@#$%^&*()_+{}|\\|/:=?;~]/i.test(password)) {
                alert('La contraseña debe tener al menos un caractérfico punctuación');
                return;
            }

            // Validación de caracteres de texto de texto
            if (!/[a-zA-Z0-9_-@#$%^&*()_+{}|\\|/:=?;~]/
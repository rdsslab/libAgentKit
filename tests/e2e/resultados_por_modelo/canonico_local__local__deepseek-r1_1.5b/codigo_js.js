function email() {
    if (typeof email === 'undefined') {
        return "El correo electrónico es null o no existe";
    }
    
    if (/[@\\\]\+\/\:\;\_]/.test(email)) {
        return "El correo electrónico está con caracteres inválidos";
    }
    
    const local = email.match(/\A\w+\/\w+@(\w+)\z/);
    if (local === null || local.length === 0) {
        return "El correo electrónico está mal estructurado";
    }
    
    if (!/[a-zA-Z0-9_+/\-\/:;=]/.test(local)) {
        return "El correo electrónico está mal estructurado";
    }
    
    const network = email.match(/\A[\+/\